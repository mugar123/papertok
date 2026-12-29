import '../../../tests/dom/dom-environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { Band } from './passage-bands.ts';
import { bandPainter } from './passage-bands.ts';

// jsdom lays nothing out: every block is a 600 by 40 box with one line, measured through the
// calls the painter makes, which are counted per block.
/** jsdom has no TransitionEvent: the property the painter reads is set on a plain one. */
const fadeEnd = (propertyName = 'opacity') => Object.assign(new window.Event('transitionend', { bubbles: true }), { propertyName });

function article(t: TestContext, withStaged = false, formulaIn: number[] = []) {
  const windowRange = (window as unknown as { Range: typeof Range }).Range;
  for (const [name, value] of [
    ['NodeFilter', (window as unknown as { NodeFilter: typeof NodeFilter }).NodeFilter],
    ['Range', windowRange],
  ] as const) {
    if (name in globalThis) continue;
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => Reflect.deleteProperty(globalThis, name));
  }
  // Left in place: the painter lets go of it when it is disposed, after this function's cleanups.
  const fonts = { addEventListener() {}, removeEventListener() {} };
  Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
  const box = { left: 0, top: 0, right: 600, bottom: 40, width: 600, height: 40 };
  const drawn = Object.getOwnPropertyDescriptor(windowRange.prototype, 'getClientRects');
  Object.defineProperty(windowRange.prototype, 'getClientRects', { configurable: true, value: () => [box] });
  t.after(() => {
    if (drawn) Object.defineProperty(windowRange.prototype, 'getClientRects', drawn);
    else Reflect.deleteProperty(windowRange.prototype, 'getClientRects');
  });
  const root = document.createElement('div');
  const formula = '<span class="ft-math">x</span>';
  root.innerHTML = [1, 2, 3, 4].map(n => `<p data-passage="b${n}">Paragraph ${n} of the paper, with its words.${formulaIn.includes(n) ? formula : ''}</p>`).join('');
  document.body.append(root);
  t.after(() => root.remove());
  const measured = new Map<string, number>();
  // The view is the first 800 pixels; a block's top can be set further down the paper.
  const tops: Record<string, number> = {};
  Object.defineProperty(root, 'clientHeight', { configurable: true, value: 800 });
  root.getBoundingClientRect = () => ({ left: 0, top: 0, right: 600, bottom: 800, width: 600, height: 800, x: 0, y: 0, toJSON: () => ({}) });
  for (const block of root.querySelectorAll<HTMLElement>('p')) {
    block.getBoundingClientRect = () => {
      measured.set(block.dataset.passage!, (measured.get(block.dataset.passage!) ?? 0) + 1);
      const top = tops[block.dataset.passage!] ?? 0;
      return { ...box, top, bottom: top + box.height, x: 0, y: top, toJSON: () => box };
    };
  }
  if (withStaged) {
    const current = document.createElement('article');
    current.dataset.readerCurrent = '';
    current.append(...root.childNodes);
    const staged = current.cloneNode(true) as HTMLElement;
    delete staged.dataset.readerCurrent;
    staged.dataset.readerStaged = '';
    root.append(current, staged);
  }
  const painter = bandPainter(root);
  t.after(() => painter.dispose());
  const band = (id: string, n: number): Band => {
    const range = document.createRange();
    range.selectNodeContents(root.querySelector(`[data-passage="b${n}"]`)!.firstChild!);
    return { id, range, color: 'yellow' };
  };
  const frame = () => new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); });
  return { root, painter, band, measured, frame, tops };
}

test('after a reflow the highlights in sight are painted at once, and the ones far away on the frames after', async (t) => {
  const { root, painter, band, frame, tops } = article(t);
  tops.b3 = 9000;
  tops.b4 = 12000;
  painter.show(() => [band('h1', 1), band('h3', 3), band('h4', 4)]);
  await frame();
  const painted = () => [...root.querySelectorAll<HTMLElement>('.vn-band')].map(layer => layer.parentElement!.dataset.passage).sort();
  assert.deepEqual(painted(), ['b1']);
  await frame();
  await frame();
  assert.deepEqual(painted(), ['b1', 'b3', 'b4']);
});

test('a highlight in a group of blocks out of sight waits without its paragraph being measured', async (t) => {
  const { root, painter, band, measured, frame } = article(t);
  const group = document.createElement('div');
  group.className = 'ft-group';
  group.getBoundingClientRect = () => new window.DOMRect(0, 9000, 600, 400);
  const paragraphs = root.querySelectorAll('p');
  paragraphs[2].before(group);
  group.append(paragraphs[2], paragraphs[3]);
  painter.show(() => [band('h1', 1), band('h3', 3)]);
  await frame();
  assert.deepEqual([...measured.keys()], ['b1']);
  await frame();
  await frame();
  assert.ok(root.querySelector('[data-passage="b3"] .vn-band'), 'it is painted on a later frame');
});

test('a far highlight a stroke is about to draw is painted at once', async (t) => {
  const { root, painter, band, frame, tops } = article(t);
  tops.b4 = 12000;
  painter.hold('h4');
  painter.show(() => [band('h1', 1), band('h4', 4)]);
  await frame();
  assert.ok(root.querySelector('[data-passage="b4"] .vn-band[data-arriving]'));
});

test('a highlight added to the list measures only the paragraph it is in', async (t) => {
  const { root, painter, band, measured, frame } = article(t);
  const first = [band('h1', 1), band('h2', 2)];
  painter.show(() => first);
  await frame();
  assert.equal(root.querySelectorAll('.vn-band').length, 2);
  measured.clear();

  const added = [...first, band('h3', 3)];
  painter.show(() => added);
  await frame();
  assert.deepEqual([...measured.keys()], ['b3']);
  assert.equal(root.querySelectorAll('.vn-band').length, 3);

  // Taking one away repaints its paragraph alone, and its band fades out and goes.
  measured.clear();
  painter.show(() => added.filter(item => item.id !== 'h1'));
  await frame();
  assert.deepEqual([...measured.keys()], []);
  const taken = root.querySelector('[data-passage="b1"] .vn-band[data-leaving]')!;
  taken.dispatchEvent(fadeEnd());
  assert.equal(root.querySelector('[data-passage="b1"] .vn-band'), null);
  assert.ok(root.querySelector('[data-passage="b2"] .vn-band'));
});

test('a held band is painted out of sight until released, and its boxes are known in reading order', async (t) => {
  const { root, painter, band, frame } = article(t);
  painter.hold('h4');
  painter.show(() => [band('h4', 4), band('h2', 2)]);
  await frame();
  const held = root.querySelector('[data-passage="b4"] .vn-band');
  assert.ok(held?.hasAttribute('data-arriving'));
  assert.equal(root.querySelector('[data-passage="b2"] .vn-band')?.hasAttribute('data-arriving'), false);
  assert.deepEqual(painter.boxesOf('h4').map(({ block, color }) => [block.dataset.passage, color]), [['b4', 'yellow']]);
  painter.release('h4');
  assert.equal(held?.hasAttribute('data-arriving'), false);
  assert.deepEqual(painter.boxesOf('missing'), []);
});

test('staging another revision cannot invalidate or repaint the visible highlights', async t => {
  const { root, painter, band, frame, measured } = article(t, true);
  painter.show(() => [band('h1', 1)]);
  await frame();
  assert.ok(root.querySelector('[data-reader-current] .vn-band'));
  const version = painter.textVersion();
  measured.clear();
  root.querySelector('[data-reader-staged] p')!.append(' more prepared text');
  await frame();
  assert.equal(painter.textVersion(), version);
  assert.equal(measured.size, 0);
  assert.equal(root.querySelector('[data-reader-staged] .vn-band'), null);
  root.querySelector('[data-reader-current] p')!.append(' visible text');
  await frame();
  assert.ok(painter.textVersion() > version, 'editing the visible text still invalidates its ranges');
});

test('a text mounted in parts is measured again once its last part is in, not at every part', async t => {
  const { root, painter, band, frame, measured } = article(t, true);
  const current = root.querySelector<HTMLElement>('[data-reader-current]')!;
  current.dataset.readerFilling = '';
  painter.show(() => [band('h1', 1)]);
  await frame();
  assert.ok(current.querySelector('.vn-band'), 'a highlight in the first part is painted');
  const part = (text: string) => Object.assign(document.createElement('p'), { textContent: text });
  measured.clear();
  const version = painter.textVersion();
  current.append(part('A later part.'));
  await frame();
  await frame();
  assert.equal(measured.size, 0, 'a part in the middle measures nothing');
  assert.ok(painter.textVersion() > version, 'ranges found before it are still outdated');
  delete current.dataset.readerFilling;
  current.append(part('The last part.'));
  await frame();
  assert.ok((measured.get('b1') ?? 0) > 0, 'the last part measures the highlights again');
});

function select(root: HTMLElement, from: number, to: number) {
  const text = (n: number) => root.querySelector(`[data-passage="b${n}"]`)!.firstChild!;
  window.getSelection()!.setBaseAndExtent(text(from), 2, text(to), 9);
  document.dispatchEvent(new window.Event('selectionchange'));
}

test('the selection is a band only in the paragraphs with a formula, where the engine paints it badly', async (t) => {
  const { root, painter, frame } = article(t, false, [2]);
  t.after(() => window.getSelection()!.removeAllRanges());
  painter.show(() => []);
  await frame();
  select(root, 1, 3);
  await frame();
  const banded = () => [...root.querySelectorAll<HTMLElement>('.vn-band[data-color="selection"]')].map(layer => layer.parentElement!.dataset.passage);
  assert.deepEqual(banded(), ['b2']);
  window.getSelection()!.removeAllRanges();
  document.dispatchEvent(new window.Event('selectionchange'));
  await frame();
  assert.deepEqual(banded(), []);
});

test('a selection that grows measures the paragraphs its end moved over, not the ones it already covered', async (t) => {
  const { root, painter, frame, measured } = article(t, false, [1, 2, 3, 4]);
  t.after(() => window.getSelection()!.removeAllRanges());
  painter.show(() => []);
  await frame();
  select(root, 1, 3);
  await frame();
  assert.equal(root.querySelectorAll('.vn-band[data-color="selection"]').length, 3);
  measured.clear();
  select(root, 1, 4);
  await frame();
  assert.deepEqual([...measured.keys()].sort(), ['b3', 'b4']);
  assert.equal(root.querySelectorAll('.vn-band[data-color="selection"]').length, 4);
});

test('a formula in a list item makes the selection a band in that item, not in the list around it', async (t) => {
  const { root, painter, frame } = article(t);
  t.after(() => window.getSelection()!.removeAllRanges());
  const list = document.createElement('ul');
  list.dataset.passage = 'list';
  list.innerHTML = '<li data-passage="item">An item of the list, with its words.<span class="ft-math">y</span></li>';
  root.append(list);
  painter.show(() => []);
  await frame();
  const words = list.querySelector('li')!.firstChild!;
  window.getSelection()!.setBaseAndExtent(words, 2, words, 9);
  document.dispatchEvent(new window.Event('selectionchange'));
  await frame();
  assert.deepEqual([...root.querySelectorAll<HTMLElement>('.vn-band[data-color="selection"]')].map(layer => layer.parentElement!.dataset.passage), ['item']);
});

test('the mark the highlighter just made goes in fresh, and no other band added to the list does', async (t) => {
  const { root, painter, band, frame } = article(t);
  const first = [band('h1', 1)];
  painter.show(() => first);
  await frame();
  const layer = (n: number) => root.querySelector<HTMLElement>(`[data-passage="b${n}"] .vn-band`)!;
  assert.equal(layer(1).hasAttribute('data-fresh'), false);

  painter.inkNext();
  const stroked = [...first, band('h2', 2)];
  painter.show(() => stroked);
  await frame();
  assert.equal(layer(2).hasAttribute('data-fresh'), true);
  assert.equal(layer(1).hasAttribute('data-fresh'), false);
  // Dried, it is a mark like the others.
  layer(2).dispatchEvent(new window.Event('transitionend'));
  assert.equal(layer(2).hasAttribute('data-fresh'), false);

  painter.show(() => [...stroked, band('h3', 3)]);
  await frame();
  assert.equal(layer(3).hasAttribute('data-fresh'), false);
});

test('a highlight taken from the list fades out before its mark goes, and a passage being noted goes at once', async (t) => {
  const { root, painter, band, frame } = article(t);
  painter.show(() => [band('h1', 1), band('pending', 2)]);
  await frame();
  const layer = (n: number) => root.querySelector<HTMLElement>(`[data-passage="b${n}"] .vn-band`);
  const taken = layer(1)!;

  painter.show(() => []);
  await frame();
  assert.equal(layer(2), null);
  assert.equal(layer(1), taken);
  assert.equal(taken.hasAttribute('data-leaving'), true);
  assert.equal(painter.at(taken.parentElement, 10, 10), null, 'a mark on its way out answers no pointer');
  // A colour still drying, or a fade inside the mark, ends before the mark's own.
  taken.dispatchEvent(fadeEnd('background-color'));
  taken.appendChild(document.createElement('span')).dispatchEvent(fadeEnd());
  assert.equal(layer(1), taken);
  taken.dispatchEvent(fadeEnd());
  assert.equal(layer(1), null);
});

test('a mark whose fade never runs is still taken away, and disposing takes the ones still fading', async (t) => {
  const { root, painter, band, frame } = article(t);
  painter.show(() => [band('h1', 1), band('h3', 3)]);
  await frame();
  painter.show(() => [band('h3', 3)]);
  await frame();
  await new Promise(resolve => { setTimeout(resolve, 600); });
  assert.equal(root.querySelector('[data-passage="b1"] .vn-band'), null);

  painter.show(() => []);
  await frame();
  assert.equal(root.querySelectorAll('.vn-band').length, 1);
  painter.dispose();
  assert.equal(root.querySelectorAll('.vn-band').length, 0);
});

/** The painter's ResizeObserver, whose reports the test sends itself. */
function resizes(t: TestContext) {
  type Report = { target: Element; contentRect: { width: number; height: number } }[];
  const original = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver')!;
  let notify: (report: Report) => void = () => {};
  Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: class {
    constructor(callback: typeof notify) { notify = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  } });
  t.after(() => Object.defineProperty(globalThis, 'ResizeObserver', original));
  return (target: Element, width: number, height: number) => notify([{ target, contentRect: { width, height } }]);
}

/** Paints a highlight in sight and one far down the paper, and gives the first size of each. */
async function paintedNearAndFar(t: TestContext) {
  const resized = resizes(t);
  const { root, painter, band, measured, frame, tops } = article(t);
  tops.b4 = 12000;
  painter.show(() => [band('h1', 1), band('h2', 2), band('h4', 4)]);
  await frame();
  await frame();
  const block = (n: number) => root.querySelector(`[data-passage="b${n}"]`)!;
  assert.equal(root.querySelectorAll('.vn-band').length, 3);
  resized(root, 600, 800);
  for (const n of [1, 2, 4]) resized(block(n), 600, 40);
  measured.clear();
  return { root, painter, band, measured, frame, resized, block };
}

test('a view that only changes height measures no highlight', async (t) => {
  const { root, measured, frame, resized } = await paintedNearAndFar(t);
  resized(root, 600, 500);
  await frame();
  await frame();
  assert.deepEqual([...measured.keys()], []);
});

test('a paragraph that changes size has its highlight measured at once, and no other paragraph does', async (t) => {
  const { measured, frame, resized, block } = await paintedNearAndFar(t);
  resized(block(2), 600, 80);
  assert.deepEqual([...measured.keys()], ['b2']);
  await frame();
  await frame();
  assert.deepEqual([...measured.keys()], ['b2']);
});

test('a paragraph out of sight that changes size has its highlight measured on a later frame', async (t) => {
  const { measured, frame, resized, block } = await paintedNearAndFar(t);
  resized(block(4), 600, 80);
  assert.equal(measured.get('b4'), 1, 'only where it stands is read');
  await frame();
  assert.ok(measured.get('b4')! > 1);
  assert.deepEqual([...measured.keys()], ['b4']);
});

test('a paragraph that changes size leaves a new list waiting for its frame', async (t) => {
  const { root, painter, band, frame, resized, block } = await paintedNearAndFar(t);
  painter.show(() => [band('h1', 1), band('h2', 2), band('h3', 3), band('h4', 4)]);
  resized(block(1), 600, 80);
  assert.equal(root.querySelector('[data-passage="b3"] .vn-band'), null);
  await frame();
  assert.ok(root.querySelector('[data-passage="b3"] .vn-band'));
});

test('a figure that changes size has the highlight of its caption measured too', async (t) => {
  const resized = resizes(t);
  const { root, painter, band, measured, frame } = article(t);
  const figure = document.createElement('figure');
  figure.dataset.passage = 'figure';
  const [first] = root.querySelectorAll('p');
  first.before(figure);
  figure.append('Words of the figure itself.', first);
  const range = document.createRange();
  range.selectNodeContents(figure.firstChild!);
  painter.show(() => [{ id: 'outer', range, color: 'yellow' }, band('h1', 1), band('h2', 2)]);
  await frame();
  assert.equal(root.querySelectorAll('.vn-band').length, 3);
  resized(figure, 600, 80);
  measured.clear();
  resized(figure, 600, 120);
  assert.deepEqual([...measured.keys()], ['b1']);
});

test('a view that changes width has the highlights in sight measured at once, and the far ones after', async (t) => {
  const { root, measured, frame, resized } = await paintedNearAndFar(t);
  resized(root, 500, 800);
  assert.ok(measured.get('b1')! > 1);
  assert.ok(measured.get('b2')! > 1);
  assert.equal(measured.get('b4'), 1, 'only where it stands is read');
  await frame();
  assert.ok(measured.get('b4')! > 1);
});

/** Records what is searched for in the whole text from now on. */
function wholeTextSearches(t: TestContext, root: HTMLElement) {
  const searches: string[] = [];
  const query = root.querySelectorAll.bind(root);
  t.mock.method(root, 'querySelectorAll', (selector: string) => {
    searches.push(selector);
    return query(selector);
  });
  return searches;
}

function selectBetween(from: Node, start: number, to: Node, end: number) {
  window.getSelection()!.setBaseAndExtent(from, start, to, end);
  document.dispatchEvent(new window.Event('selectionchange'));
}

test('a selection dragged within a paragraph never searches the whole text', async (t) => {
  const { root, painter, band, frame } = article(t, false, [2]);
  t.after(() => window.getSelection()!.removeAllRanges());
  painter.show(() => [band('h1', 1), band('h3', 3)]);
  await frame();
  const searches = wholeTextSearches(t, root);
  const [prose, withFormula] = root.querySelectorAll('p');
  searches.length = 0;
  for (const end of [5, 9, 14]) {
    selectBetween(prose.firstChild!, 2, prose.firstChild!, end);
    await frame();
  }
  assert.equal(root.querySelector('[data-selected]'), null);
  for (const end of [5, 9, 14]) {
    selectBetween(withFormula.firstChild!, 2, withFormula.firstChild!, end);
    await frame();
  }
  assert.ok(withFormula.querySelector('.vn-band[data-color="selection"]'));
  assert.equal(root.querySelector('[data-selected]'), null);
  selectBetween(withFormula.firstChild!, 2, withFormula.querySelector('.ft-math')!.firstChild!, 1);
  await frame();
  assert.ok(withFormula.querySelector('.ft-math[data-selected]'));
  assert.deepEqual(searches, []);
});

test('the blocks of a text are listed once for highlights across paragraphs, and again when the text changes', async (t) => {
  const { root, painter, frame, band } = article(t);
  painter.show(() => []);
  await frame();
  const searches = wholeTextSearches(t, root);
  const blockSearches = () => searches.filter(selector => selector.includes('[data-passage]')).length;
  const across = (id: string, from: number, to: number): Band => {
    const { range } = band(id, from);
    range.setEnd(band(id, to).range.endContainer, 5);
    return { id, range, color: 'yellow' };
  };
  painter.show(() => [across('h1', 1, 3)]);
  await frame();
  painter.show(() => [across('h1', 1, 3), across('h2', 2, 4)]);
  await frame();
  assert.equal(blockSearches(), 0, 'the list found with the text still stands');
  const added = Object.assign(document.createElement('p'), { textContent: 'A paragraph between the others.' });
  added.dataset.passage = 'added';
  root.children[1].after(added);
  await frame();
  await frame();
  assert.equal(blockSearches(), 1);
  assert.ok(added.querySelector('.vn-band'), 'a highlight that reaches over the new paragraph covers it');
});

test('a selection marks the formulas it reaches, from inside one or across several', async (t) => {
  const { root, painter, frame } = article(t);
  t.after(() => window.getSelection()!.removeAllRanges());
  const paragraph = root.querySelector('p')!;
  paragraph.innerHTML = 'Let <span class="ft-math" id="f1"><math><mi>abc</mi><mi>d</mi></math></span> and <span class="ft-math" id="f2">y</span> be.';
  root.querySelectorAll('p')[1].insertAdjacentHTML('beforeend', '<span class="ft-math" id="f3">z</span>');
  painter.show(() => []);
  await frame();
  const marked = async (from: Node, start: number, to: Node, end: number) => {
    selectBetween(from, start, to, end);
    await frame();
    return [...root.querySelectorAll('[data-selected]')].map(formula => formula.id);
  };
  const [first, second] = paragraph.querySelectorAll('mi');
  const [before, , between, , after] = paragraph.childNodes;
  assert.deepEqual(await marked(first.firstChild!, 0, first.firstChild!, 2), ['f1'], 'within one letter run of a formula');
  assert.deepEqual(await marked(first.firstChild!, 1, second.firstChild!, 1), ['f1'], 'within a formula');
  assert.deepEqual(await marked(before, 1, between, 2), ['f1'], 'over a formula');
  assert.deepEqual(await marked(before, 1, after, 2), ['f1', 'f2'], 'over several');
  assert.deepEqual(await marked(between, 1, root.querySelector('#f3')!.firstChild!, 1), ['f2', 'f3'], 'across paragraphs');
  assert.deepEqual(await marked(between, 1, between, 3), []);
});
