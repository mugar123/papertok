import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopPaintRange, extendSelectionPastEdges, isAbstractSelection, isInsideRange, observeDesktopTextSelection } from './desktop-text-selection.ts';

test('a paragraph selection at the edge of adjacent controls copies just the abstract', () => {
  const card = document.createElement('article');
  card.innerHTML = '<button>Previous</button><div class="pc-abstract"><p>All the words.</p></div><button>Next</button>';
  const [previous, abstract, next] = card.children;
  const words = abstract.querySelector('p')!.firstChild!;
  const range = document.createRange();
  range.setStart(words, 0);
  range.setEnd(next, 0);
  assert.equal(range.toString(), 'All the words.');
  assert.ok(isAbstractSelection(range));

  range.setStart(previous, previous.childNodes.length);
  assert.ok(isAbstractSelection(range));
  range.setEnd(next.firstChild!, 1);
  assert.equal(range.toString(), 'All the words.N');
  assert.equal(isAbstractSelection(range), false);
  range.setStart(previous.firstChild!, 7);
  range.setEnd(words, 3);
  assert.equal(range.toString(), 'sAll');
  assert.equal(isAbstractSelection(range), false);
});

test('a selection that goes leaves nothing painted, in the page text as in the agent panel', t => {
  const highlights = new Map<string, object>();
  const originalEvent = globalThis.Event;
  // A screen that allows motion and can paint a highlight, so a fade would show here.
  Object.defineProperties(globalThis, {
    Event: { configurable: true, writable: true, value: window.Event },
    CSS: { configurable: true, value: { highlights } },
    Highlight: { configurable: true, value: Object },
    matchMedia: { configurable: true, value: () => ({ matches: false }) },
  });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  const page = document.body.appendChild(document.createElement('main'));
  page.innerHTML = '<aside class="ag-panel"><p>Agent answer</p></aside><p>Page text</p>';
  const [answer, outside] = [...page.querySelectorAll('p')].map(p => p.firstChild!);
  let animations = 0;
  for (const element of [page, ...page.querySelectorAll('p')]) {
    Object.defineProperty(element, 'animate', { value: () => { animations += 1; return { cancel() {} }; } });
  }
  const stop = observeDesktopTextSelection();
  const selection = window.getSelection()!;
  t.after(() => {
    stop();
    selection.removeAllRanges();
    page.remove();
    Reflect.deleteProperty(document, 'fonts');
    globalThis.Event = originalEvent;
    for (const key of ['CSS', 'Highlight', 'matchMedia']) Reflect.deleteProperty(globalThis, key);
  });

  for (const [start, end] of [[answer, answer], [answer, outside], [outside, outside]] as const) {
    selection.setBaseAndExtent(start, 0, end, end.textContent!.length);
    document.dispatchEvent(new window.Event('selectionchange'));
    assert.ok(desktopPaintRange()?.toString().includes(start.textContent!));
    selection.removeAllRanges();
    document.dispatchEvent(new window.Event('selectionchange'));
    assert.equal(desktopPaintRange(), null);
    assert.equal(highlights.size, 0);
    assert.equal(animations, 0);
  }
});

test('selecting across a formula covers the full height of the text on both sides', t => {
  const panel = document.body.appendChild(document.createElement('div'));
  panel.className = 'pc-abstract';
  panel.innerHTML = '<p><span class="scientific-text" style="line-height:24px">before<span class="katex">x</span>after</span></p>';
  const text = panel.querySelector<HTMLElement>('.scientific-text')!;
  const bounds = [new window.DOMRect(0, 3, 54, 18), new window.DOMRect(54, 3, 20, 18),
    new window.DOMRect(74, 3, 42, 18), new window.DOMRect(0, 27, 38, 18)];
  const range = document.createRange();
  range.selectNodeContents(text);
  Object.defineProperty(globalThis, 'DOMRect', { configurable: true, value: window.DOMRect });
  Object.defineProperty(text, 'getClientRects', { value: () => bounds });
  Object.defineProperty(window.Range.prototype, 'getClientRects', { configurable: true, value: () => bounds });
  t.after(() => {
    panel.remove();
    Reflect.deleteProperty(globalThis, 'DOMRect');
    Reflect.deleteProperty(window.Range.prototype, 'getClientRects');
  });
  const hit = (x: number, y: number) => {
    const event = new MouseEvent('contextmenu', { clientX: x, clientY: y });
    text.dispatchEvent(event);
    return isInsideRange(event, range);
  };
  assert.ok(hit(23, 18));
  assert.ok(hit(63, 12));
  assert.ok(hit(105, 5));
  assert.ok(hit(26, 38));
  assert.equal(hit(64, 38), false);
});

test('a drag held past the edge of the text keeps the selection on the text as it scrolls', async t => {
  const scroller = document.createElement('div');
  scroller.innerHTML = '<p>The words of a long paper, scrolled under a pointer held below them.</p>';
  document.body.append(scroller);
  const words = scroller.querySelector('p')!.firstChild!;
  // The text is the 600 by 400 box from (0, 100); each frame the engine has scrolled a word further.
  scroller.getBoundingClientRect = () => ({ left: 0, top: 100, right: 600, bottom: 500, width: 600, height: 400, x: 0, y: 100, toJSON: () => ({}) });
  Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 600 });
  const asked: [number, number][] = [];
  Object.defineProperty(document, 'caretPositionFromPoint', { configurable: true, value: (x: number, y: number) => {
    asked.push([x, y]);
    return { offsetNode: words, offset: 10 + asked.length * 5 };
  } });
  const letGo = () => window.dispatchEvent(new window.MouseEvent('mouseup', { button: 0 }));
  t.after(() => {
    letGo();
    Reflect.deleteProperty(document, 'caretPositionFromPoint');
    window.getSelection()!.removeAllRanges();
    scroller.remove();
  });
  const selection = window.getSelection()!;
  const frame = () => new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); });
  const move = (clientX: number, clientY: number) => window.dispatchEvent(new window.MouseEvent('mousemove', { clientX, clientY, buttons: 1 }));
  selection.setBaseAndExtent(words, 2, words, 9);
  extendSelectionPastEdges(scroller);

  // Over the text the engine's own selection is right, and is left alone.
  move(300, 300);
  await frame();
  assert.deepEqual(asked, []);
  assert.equal(selection.focusOffset, 9);

  // Below it, the selection ends at the text nearest the pointer, and follows the text frame by frame.
  move(300, 700);
  assert.deepEqual(asked, [[300, 499]]);
  assert.equal(selection.focusOffset, 15);
  assert.equal(selection.anchorOffset, 2);
  await frame();
  assert.equal(selection.focusOffset, 20);

  // Let go of, it stops, and a pointer that moves outside afterwards selects nothing. A link dragged
  // out of the text and another window coming forward end it with no button let go.
  for (const end of ['mouseup', 'dragstart', 'blur']) {
    extendSelectionPastEdges(scroller);
    move(300, 700);
    window.dispatchEvent(new window.MouseEvent(end));
    const { focusOffset } = selection;
    await frame();
    move(300, 800);
    await frame();
    assert.equal(selection.focusOffset, focusOffset, end);
  }
});
