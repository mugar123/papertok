import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { replacePdfText } from './pdf-text-selection.ts';

const selection = document.getSelection()!;
test.afterEach(() => {
  selection.removeAllRanges();
  document.body.replaceChildren();
});

function layer(scale: number) {
  const page = document.createElement('div');
  const group = document.createElement('span');
  group.className = 'markedContent';
  const lines = ['one two', 'two three'].map(text => {
    const span = document.createElement('span');
    span.textContent = text;
    span.style.setProperty('--scale-x', String(scale));
    return span;
  });
  group.append(lines[0], document.createElement('br'), lines[1]);
  page.append(group);
  return { page, start: lines[0].firstChild!, end: lines[1].firstChild! };
}

test('a PDF redraw updates glyph positions and keeps the backward range checked by the passage menu', () => {
  const { page, start, end } = layer(1);
  document.body.append(page);
  selection.setBaseAndExtent(end, 3, start, 4);
  const range = selection.getRangeAt(0);
  replacePdfText(page, layer(1.25).page, true);
  assert.equal(selection.toString(), 'twotwo');
  assert.ok(selection.anchorNode === end && selection.focusNode === start);
  assert.equal(selection.anchorOffset, 3);
  assert.equal(selection.focusOffset, 4);
  assert.ok(selection.getRangeAt(0) === range);
  for (const point of [start, end]) assert.equal(point.parentElement!.style.getPropertyValue('--scale-x'), '1.25');
});

test('each end of a selection across pages survives its own redraw, including element offsets', () => {
  const a = layer(1), b = layer(1);
  document.body.append(a.page, b.page);
  selection.setBaseAndExtent(a.end, 4, b.start.parentElement!, 1);
  replacePdfText(b.page, layer(2).page, true);
  assert.equal(selection.toString(), 'threeone two');
  replacePdfText(a.page, layer(2).page, true);
  assert.equal(selection.toString(), 'threeone two');
  assert.ok(selection.anchorNode === a.end && selection.focusNode === b.start.parentElement);
});

test('a different document or changed text uses the fresh layer even at a selected page', () => {
  for (const sameDocument of [false, true]) {
    const { page, start } = layer(1);
    document.body.append(page);
    selection.selectAllChildren(start.parentElement!);
    const next = layer(1.25);
    if (sameDocument) next.end.textContent = 'different';
    replacePdfText(page, next.page, sameDocument);
    assert.ok(page.contains(next.start) && !start.isConnected);
    assert.ok(selection.isCollapsed);
  }
});

test('a changed line break takes precedence even if all the characters match', () => {
  const { page, start } = layer(1);
  const next = layer(2);
  next.page.querySelector('br')!.remove();
  document.body.append(page);
  selection.selectAllChildren(start.parentElement!);
  assert.equal(page.textContent, next.page.textContent);
  replacePdfText(page, next.page, true);
  assert.ok(page.contains(next.start) && !start.isConnected);
  assert.equal(page.querySelector('br'), null);
});

test('a selection elsewhere is untouched while an unselected page is replaced', () => {
  const a = layer(1), b = layer(1), next = layer(2);
  document.body.append(a.page, b.page);
  selection.selectAllChildren(a.page);
  const text = selection.toString();
  replacePdfText(b.page, next.page, true);
  assert.ok(b.page.contains(next.start));
  assert.equal(selection.toString(), text);
});
