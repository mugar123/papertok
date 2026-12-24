import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { changedReaderPassage, changeIsInAbstract, goToReaderChange, scrollReaderPassage } from './reader-change-location.ts';
import type { FullText } from '../../utils/full-text.ts';

const doc = (texts: string[], id: string): FullText => ({ source: 'editor', sourceUrl: `papertok-editor://${id}`, abstract: [], body: texts.map(text => ({ t: 'p', children: [{ t: 'text', text }] })), notes: [], references: [], conversionErrors: 0 });

test('a change points into the abstract by this revision’s passage or an installed annotation token', () => {
  const paper = doc(['Body'], 'new-build');
  paper.abstract = [{ t: 'p', children: [{ t: 'strong', children: [{ t: 'highlight', token: 'native-anchor', color: 'yellow', children: [{ t: 'text', text: 'Abstract' }] }] }] }];
  assert.equal(changeIsInAbstract(paper, { passage: 'e:new-build:a0' }), true);
  assert.equal(changeIsInAbstract(paper, { passage: 'a0', sourcePassage: 'native-anchor' }), true);
  assert.equal(changeIsInAbstract(paper, { passage: 'a0', quote: 'Abstract' }), true);
  assert.equal(changeIsInAbstract(paper, { passage: 'e:old-build:a0', quote: 'Abstract' }), true);
  assert.equal(changeIsInAbstract(paper, { passage: 'e:old-build:a0:0:0', quote: 'Abstract' }), true);
  assert.equal(changeIsInAbstract(paper, { passage: 'e:old-build:a0' }), false);
  assert.equal(changeIsInAbstract(paper, { passage: 'e:old-build:b0', quote: 'Body' }), false);
  assert.equal(changeIsInAbstract(paper, { passage: 'e:new-build:b0', sourcePassage: 'body-note' }), false);
});

test('change destinations belong to the new revision, including duplicate additions', () => {
  assert.deepEqual(changedReaderPassage(doc(['Same', 'Old', 'End'], 'before'), doc(['Same', 'Translated', 'End'], 'after')), { passage: 'e:after:b1' });
  assert.deepEqual(changedReaderPassage(doc(['Same'], 'before'), doc(['Same', 'Same'], 'after')), { passage: 'e:after:b1' });
  assert.deepEqual(changedReaderPassage(doc(['Opening', 'Repeated', 'End'], 'before'), doc(['Repeated', 'Opening', 'Repeated', 'End'], 'after')), { passage: 'e:after:b0' });
  assert.deepEqual(changedReaderPassage(doc(['A', 'B'], 'before'), doc(['B', 'A', 'B', 'C'], 'after')), { passage: 'e:after:b0' });
  assert.equal(changedReaderPassage(doc(['Same'], 'before'), doc(['Same'], 'after')), null);
});

test('a replaced opening paragraph remains locatable when its new text occurs again and a later paragraph was deleted', () => {
  const before = doc(['Draft', 'Anchor', 'Draft', 'Final', 'Remove this paragraph'], 'before');
  const after = doc(['Final', 'Anchor', 'Draft', 'Final'], 'after');
  assert.deepEqual(changedReaderPassage(before, after), { passage: 'e:after:b0' });
  assert.equal(changedReaderPassage(before, doc(['Draft', 'Anchor', 'Draft', 'Final'], 'after')), null);
});

test('a large appended group stays locatable even when every passage repeats the retained prefix', () => {
  const opening = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}`);
  const prior = [...opening, 'Appendix'];
  assert.deepEqual(changedReaderPassage(doc(prior, 'before'), doc([...prior, ...opening], 'after')), { passage: 'e:after:b61' });
  assert.equal(changedReaderPassage(doc([...prior, ...opening], 'before'), doc(prior, 'after')), null);
});

test('a changed inline formula supplies the destination inside otherwise unchanged prose', () => {
  const formula = (operator: string, id: string) => {
    const paper = doc(['Introduction', 'Result'], id);
    paper.body[1] = { t: 'p', children: [{ t: 'text', text: 'The result is ' },
      { t: 'strong', children: [{ t: 'math', mathml: `<math><mi>x</mi><mo>${operator}</mo><mn>1</mn></math>` }] }] };
    return paper;
  };
  assert.deepEqual(changedReaderPassage(formula('+', 'before'), formula('−', 'after')), { passage: 'e:after:b1' });
  assert.equal(changedReaderPassage(formula('+', 'before'), formula('+', 'after')), null);
});

test('Go to change waits for scrolling before the shared reference landing, and keyboard moves immediately', async t => {
  t.mock.method(window, 'matchMedia', (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }));
  const root = document.createElement('div');
  root.innerHTML = `<div data-reader-staged><p data-passage="e:build:b2"><span data-source-passage="same">Older text</span></p></div>
    <div data-reader-current><p data-passage="e:build:b2"><span data-source-passage="same">Changed text</span></p></div>`;
  document.body.append(root);
  t.after(() => root.remove());
  const paragraph = root.querySelector<HTMLElement>('[data-reader-current] p')!;
  Object.defineProperties(root, { scrollHeight: { value: 3000 }, clientHeight: { value: 600 } });
  t.mock.method(root, 'getBoundingClientRect', () => new window.DOMRect(0, 0, 600, 600));
  t.mock.method(paragraph, 'getBoundingClientRect', () => new window.DOMRect(0, 1500 - root.scrollTop, 600, 100));
  const scrolls: ScrollToOptions[] = [];
  t.mock.method(root, 'scrollTo', (options: ScrollToOptions) => { scrolls.push(options); });
  const going = goToReaderChange(root, { sourcePassage: 'same' }, true);
  assert.equal(paragraph.hasAttribute('data-landed'), false);
  assert.deepEqual(scrolls, [{ top: 1250, behavior: 'smooth' }]);
  root.dispatchEvent(new window.Event('scrollend'));
  assert.equal(paragraph.hasAttribute('data-landed'), false, 'a stale scrollend cannot illuminate an offscreen target');
  root.scrollTop = 1250;
  root.dispatchEvent(new window.Event('scrollend'));
  await going;
  assert.equal(paragraph.hasAttribute('data-landed'), true);
  assert.equal(document.activeElement, paragraph);
  paragraph.removeAttribute('data-landed');
  paragraph.removeAttribute('tabindex');
  paragraph.blur();
  await goToReaderChange(root, { passage: 'e:build:b2' }, false);
  assert.equal(document.activeElement, paragraph, 'keyboard arrival focuses prose without annotation controls');
  assert.equal(scrolls.at(-1)?.behavior, 'instant');
  assert.equal(paragraph.hasAttribute('data-landed'), false);
});

function quoteReader(t: TestContext, markup: string, measure: (range: Range, top: number) => DOMRect) {
  Object.defineProperty(globalThis, 'NodeFilter', { configurable: true, value: window.NodeFilter });
  const root = document.createElement('div');
  root.innerHTML = markup;
  document.body.append(root);
  t.after(() => { root.remove(); Reflect.deleteProperty(globalThis, 'NodeFilter'); });
  const block = root.firstElementChild as HTMLElement;
  const top = () => 600 - root.scrollTop;
  Object.defineProperties(root, { scrollHeight: { value: 2400 }, clientHeight: { value: 350 } });
  t.mock.method(root, 'getBoundingClientRect', () => new window.DOMRect(0, 40, 600, 350));
  t.mock.method(block, 'getBoundingClientRect', () => new window.DOMRect(0, top(), 600, 850));
  const scrolls: ScrollToOptions[] = [];
  t.mock.method(root, 'scrollTo', (options: ScrollToOptions) => { scrolls.push(options); root.scrollTop = options.top!; });
  const focus = t.mock.method(block, 'focus');
  const realRange = document.createRange.bind(document);
  t.mock.method(document, 'createRange', () => {
    const range = realRange();
    range.getBoundingClientRect = () => measure(range, top());
    return range;
  });
  return { root, block, top, scrolls, focus };
}

test('a keyboard jump keeps the opening quote visible in a tall paragraph even after its ID changes', async t => {
  const { root, block, top, focus } = quoteReader(t, '<p data-passage="new">Opening line. More text.</p>',
    (_, y) => new window.DOMRect(20, y, 120, 20));
  await goToReaderChange(root, { passage: 'old', quote: 'Opening line' }, false);
  assert.ok(top() >= 40 && top() + 20 <= 390, 'the first line must be inside the reader');
  assert.equal(document.activeElement, block);
  assert.deepEqual(focus.mock.calls[0].arguments[0], { preventScroll: true });
});

test('a smooth jump lands on the requested repeated words at the end of a long list', async t => {
  const matchMedia = window.matchMedia.bind(window);
  t.mock.method(window, 'matchMedia', (media: string) => ({ ...matchMedia(media), matches: false }));
  const { root, block, top, scrolls } = quoteReader(t, '<ol data-passage="items"><li>Result</li><li>Result</li></ol>',
    (range, y) => new window.DOMRect(20, y + (range.startContainer.parentElement?.matches('li:last-child') ? 830 : 0), 90, 20));
  const going = goToReaderChange(root, { passage: 'items', quote: 'Result', occurrence: 1 }, true);
  root.dispatchEvent(new window.Event('scrollend'));
  await going;
  assert.equal(scrolls[0].behavior, 'smooth');
  assert.ok(top() + 830 >= 40 && top() + 850 <= 390, 'the final occurrence must be inside the reader');
  assert.equal(document.activeElement, block);
  assert.equal(block.hasAttribute('data-landed'), true);
});

function tableReader(t: TestContext) {
  const { root, block, top, scrolls } = quoteReader(t, `<figure class="ft-table" data-passage="table">
    <div class="ft-table-scroll"><table><tbody><tr><th>Name</th><th>Result</th></tr>
    <tr><td>Run</td><td>42</td></tr></tbody></table></div></figure>`, target);
  const table = block.querySelector<HTMLElement>('.ft-table-scroll')!;
  function target() {
    return new window.DOMRect(860 - table.scrollLeft, top() + 720 - table.scrollTop, 60, 20);
  }
  Object.defineProperties(table, { clientWidth: { value: 260 }, clientHeight: { value: 180 },
    scrollWidth: { value: 1300 }, scrollHeight: { value: 1000 } });
  t.mock.method(table, 'getBoundingClientRect', () => new window.DOMRect(30, top(), 260, 180));
  t.mock.method(block.querySelector('th')!, 'getBoundingClientRect', () => new window.DOMRect(30, top(), 90, 40));
  t.mock.method(block.querySelector('td')!, 'getBoundingClientRect', () => new window.DOMRect(30, top() + 720 - table.scrollTop, 90, 20));
  t.mock.method(table, 'scrollTo', ({ left, top }: ScrollToOptions) => {
    if (left !== undefined) table.scrollLeft = Math.min(table.scrollWidth - table.clientWidth, Math.max(0, left));
    if (top !== undefined) table.scrollTop = Math.min(table.scrollHeight - table.clientHeight, Math.max(0, top));
  });
  return { root, block, table, top, target, scrolls };
}

test('a jump reveals a distant quote in both the scrollable table and the reader', async t => {
  const { root, block, top, target, scrolls } = tableReader(t);
  await goToReaderChange(root, { passage: 'table', quote: '42' }, true);
  assert.equal(scrolls[0].behavior, 'instant', 'reduced motion also applies to a pointer jump');
  assert.ok(target().left >= 120 && target().right <= 290, 'the number clears the sticky label column');
  assert.ok(target().top >= top() + 40 && target().bottom <= top() + 180, 'the number clears the sticky header');
  assert.ok(target().top >= 40 && target().bottom <= 390, 'the reader centers the number after the table scrolls');
  assert.equal(document.activeElement, block);
});

test('a visible note hidden by the pinned table labels moves only the table', t => {
  const { root, block, table, top, target, scrolls } = tableReader(t);
  root.scrollTop = 400;
  table.scrollLeft = 800;
  table.scrollTop = 706;
  const range = document.createRange();
  range.selectNodeContents(block.querySelector('td:last-child')!);
  scrollReaderPassage(root, block, range, 'smooth', true);
  assert.ok(target().left >= 120 && target().right <= 290);
  assert.ok(target().top >= top() + 40 && target().bottom <= top() + 180);
  assert.deepEqual(scrolls, []);
});

test('jumping across versions waits for a painted frame and can be interrupted before scrolling starts', async t => {
  const matchMedia = window.matchMedia.bind(window);
  t.mock.method(window, 'matchMedia', (media: string) => ({ ...matchMedia(media), matches: false }));
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  t.mock.method(globalThis, 'requestAnimationFrame', (call: FrameRequestCallback) => { frames.set(++id, call); return id; });
  t.mock.method(globalThis, 'cancelAnimationFrame', (frame: number) => frames.delete(frame));
  const paint = () => {
    const current = [...frames.values()];
    frames.clear();
    current.forEach(call => call(performance.now()));
  };
  const root = document.createElement('div');
  root.innerHTML = '<p data-passage="target">Edited passage</p>';
  document.body.append(root);
  t.after(() => root.remove());
  const scroll = t.mock.method(root, 'scrollTo', () => {});
  const controller = new AbortController();
  const first = goToReaderChange(root, { passage: 'target' }, true, controller.signal, true);
  paint();
  root.dispatchEvent(new window.Event('scrollend'));
  assert.equal(scroll.mock.callCount(), 0);
  controller.abort();
  await first;
  paint();
  assert.equal(scroll.mock.callCount(), 0);
  assert.equal(root.firstElementChild!.hasAttribute('data-landed'), false);
  const retry = goToReaderChange(root, { passage: 'target' }, true, undefined, true);
  paint();
  assert.equal(scroll.mock.callCount(), 0);
  paint();
  assert.deepEqual(scroll.mock.calls.map(call => call.arguments[0]), [{ top: 0, behavior: 'smooth' }]);
  root.dispatchEvent(new window.Event('wheel'));
  await retry;
});

test('manual scroll interrupts Go to change without snapping back or highlighting another destination', async t => {
  t.mock.method(window, 'matchMedia', (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }));
  const root = document.createElement('div');
  root.innerHTML = '<p tabindex="-1" data-passage="e:build:b2"><span data-source-passage="source-token">Changed text</span></p>';
  document.body.append(root);
  t.after(() => root.remove());
  const paragraph = root.firstElementChild as HTMLElement;
  const scrolling = t.mock.method(root, 'scrollTo', () => {});
  const going = goToReaderChange(root, { sourcePassage: 'source-token' }, true);
  root.dispatchEvent(new window.Event('wheel'));
  await going;
  root.dispatchEvent(new window.Event('scrollend'));
  assert.equal(scrolling.mock.callCount(), 2);
  assert.deepEqual(scrolling.mock.calls[1].arguments[0], { top: 0, behavior: 'instant' });
  assert.equal(paragraph.hasAttribute('data-landed'), false);
  await assert.rejects(goToReaderChange(root, { passage: 'from-another-build' }, true), /no longer/);
});

test('annotation destinations survive regenerated IDs only when the quote is unambiguous', async t => {
  Object.defineProperty(globalThis, 'NodeFilter', { configurable: true, value: window.NodeFilter });
  t.after(() => { Reflect.deleteProperty(globalThis, 'NodeFilter'); });
  const root = document.createElement('div');
  root.innerHTML = '<p tabindex="-1" data-passage="e:new:b1">The changed annotation is here.</p><p data-passage="e:new:b2">Other text.</p>';
  document.body.append(root);
  t.after(() => root.remove());
  t.mock.method(root, 'scrollTo', () => {});
  await goToReaderChange(root, { passage: 'e:old:b1', quote: 'changed annotation' }, false);
  assert.equal(document.activeElement, root.firstElementChild);
  root.lastElementChild!.textContent = 'The changed annotation is here too.';
  await assert.rejects(goToReaderChange(root, { passage: 'e:old:b1', quote: 'changed annotation' }, false), /no longer/);
  root.innerHTML = '<p data-passage="a"><span data-source-passage="duplicated">one</span></p><p data-passage="b"><span data-source-passage="duplicated">two</span></p>';
  await assert.rejects(goToReaderChange(root, { sourcePassage: 'duplicated' }, false), /more than one/);
});

test('aborting navigation stops the pending smooth scroll and never moves focus to the old destination', async t => {
  t.mock.method(window, 'matchMedia', (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }));
  const root = document.createElement('div');
  root.innerHTML = '<p tabindex="-1" data-passage="changed">Changed text</p>';
  document.body.append(root);
  t.after(() => root.remove());
  const scroll = t.mock.method(root, 'scrollTo', () => {});
  const controller = new AbortController();
  const going = goToReaderChange(root, { passage: 'changed' }, true, controller.signal);
  controller.abort();
  await going;
  root.dispatchEvent(new window.Event('scrollend'));
  assert.equal(root.firstElementChild!.hasAttribute('data-landed'), false);
  assert.notEqual(document.activeElement, root.firstElementChild);
  assert.deepEqual(scroll.mock.calls.at(-1)?.arguments[0], { top: 0, behavior: 'instant' });
});

test('new keyboard intent in the chat cancels arrival instead of stealing focus back into the Reader', async t => {
  t.mock.method(window, 'matchMedia', (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }));
  const root = document.createElement('div');
  root.innerHTML = '<p tabindex="-1" data-passage="changed">Changed text</p>';
  const chatButton = document.createElement('button');
  chatButton.textContent = 'Go to change';
  document.body.append(chatButton, root);
  t.after(() => { root.remove(); chatButton.remove(); });
  chatButton.focus();
  const going = goToReaderChange(root, { passage: 'changed' }, true);
  chatButton.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
  root.dispatchEvent(new window.Event('scrollend'));
  await going;
  assert.equal(document.activeElement, chatButton);
  assert.equal(root.firstElementChild!.hasAttribute('data-landed'), false);
});

test('keyboard jumps focus the changed title or the marker button without removing it from Tab order', async t => {
  const before = doc(['Same', 'Old'], 'before');
  const after = doc(['Same', 'Old'], 'after');
  after.title = { t: 'heading', level: 1, children: [{ t: 'text', text: 'New title' }] };
  after.passages = { title: true, abstract: [], body: ['b0', 'b1'] };
  const root = document.createElement('div');
  root.innerHTML = '<h2><span data-reader-title>New title</span></h2><div data-reader-marker="b1"><button>View PDF</button></div>';
  document.body.append(root);
  t.after(() => root.remove());
  const title = changedReaderPassage(before, after);
  assert.ok(title);
  await goToReaderChange(root, title, false);
  assert.equal(document.activeElement, root.querySelector('h2'));
  after.body[1] = { t: 'pdf-only', passages: 2 };
  const marker = changedReaderPassage(before, after);
  assert.ok(marker);
  await goToReaderChange(root, marker, false);
  assert.equal(document.activeElement, root.querySelector('button'));
  assert.equal(root.querySelector('button')?.tabIndex, 0);
});
