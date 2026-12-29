import '../../../tests/dom/dom-environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { passageClipboardText } from './passage-clipboard.ts';
import { annotationRange, draftLocation, draftRange, highlightedParts, highlightedText, occurrenceBefore, overlapping, passageFromRange, pdfPassageLookup, quoteOffsets } from './passage-range.ts';
import { MAX_NOTE_LENGTH, replacingHighlights } from '../../models/reader-passage.ts';

test('a quote is found across the line breaks and runs of spaces of the page text', () => {
  const text = 'The model\n   scored better than earlier  systems.';
  const at = quoteOffsets(text, 'model scored better');
  assert.deepEqual(at, [4, 26]);
  assert.equal(text.slice(...at), 'model\n   scored better');
});

test('a quote that is no longer in the text is not found', () => {
  assert.equal(quoteOffsets('The model scored better.', 'scored worse'), null);
  assert.equal(quoteOffsets('The model scored better.', '   '), null);
});

test('a repeated quote is found at the occurrence that was marked', () => {
  const text = 'the model fails. Later,\n the  model succeeds.';
  const second = quoteOffsets(text, 'the model', 1);
  assert.ok(second);
  assert.equal(text.slice(...second), 'the  model');
  assert.equal(quoteOffsets(text, 'the model', 2), null);
});

test('a draft follows both ends across annotation builds only while its full text and occurrence match', t => {
  Object.assign(globalThis, { CSS: window.CSS, NodeFilter: window.NodeFilter });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'CSS');
    Reflect.deleteProperty(globalThis, 'NodeFilter');
  });
  const viewport = document.createElement('div');
  viewport.innerHTML = `
    <article data-reader-staged><p data-passage="e:b1:b1">Echo. Echo.</p></article>
    <article data-reader-current>
      <p data-passage="e:b2:b1">Echo. Echo.</p>
      <p data-passage="e:b2:b2">A comparison.</p>
      <p data-passage="e:b2:b3">Next sentence.</p>
    </article>`;
  const original = { sectionId: 'e:b1:b1', quote: 'Echo.', occurrence: 1, endSectionId: 'e:b1:b3', endQuote: 'Next' };
  const draft = draftLocation(original, 'e:b1:', 'e:b2:');
  assert.equal(draft.sectionId, 'e:b2:b1');
  assert.equal(draft.endSectionId, 'e:b2:b3');
  assert.equal(original.sectionId, 'e:b1:b1');
  assert.equal(draftLocation({ sectionId: 'source-name', quote: 'Echo.' }, 'e:b1:', 'e:b2:').sectionId, 'source-name');
  const text = passageClipboardText(annotationRange(viewport, draft)!);
  const saved = { ...draft, text };
  assert.equal(draftRange(viewport, saved)?.startOffset, 6);
  assert.equal(draftRange(viewport, { ...saved, occurrence: 2 }), null);
  assert.equal(draftRange(viewport, { ...saved, endSectionId: 'e:b1:b3' }), null);
  viewport.querySelector('[data-passage="e:b2:b2"]')!.textContent = 'A different comparison.';
  assert.equal(draftRange(viewport, saved), null);
  assert.equal(draftRange(viewport, { ...original, text }), null);
});

test('a PDF quote must restore exactly one passage in the current article, including both ends', t => {
  Object.assign(globalThis, { CSS: window.CSS, NodeFilter: window.NodeFilter });
  Object.defineProperty(window.Range.prototype, 'getClientRects', { configurable: true, value: () => [new window.DOMRect(0, 0, 100, 20)] });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'CSS');
    Reflect.deleteProperty(globalThis, 'NodeFilter');
    Reflect.deleteProperty(window.Range.prototype, 'getClientRects');
  });
  const viewport = document.createElement('div');
  viewport.innerHTML = `
    <article data-reader-staged><p data-passage="b1">Results for the later group.</p></article>
    <article data-reader-current>
      <p data-passage="b1">An earlier analysis. Results for the <strong>later</strong> group.</p>
      <p data-passage="b2">The first result. The first result.</p>
      <p data-passage="b3">The final result. More details.</p>
      <p data-passage="b4">The effect was −18.5 percentage points.</p>
    </article>`;
  const find = pdfPassageLookup(viewport);
  assert.equal(find('The first result.'), null, 'two occurrences within one paragraph are ambiguous');
  assert.equal(find('Results for the later group!'), null);
  assert.equal(find('18.5 percentage points.'), null, 'a number with the opposite sign is a different result');
  assert.equal(find('8.5 percentage points.'), null);
  assert.equal(find('The effect was −18'), null);
  const picked = find('Results for the later group. The first result. The first result. The final result.');
  assert.ok(picked);
  assert.equal(picked.sectionId, 'b1');
  assert.equal(picked.quote, 'Results for the later group.');
  assert.equal(picked.endSectionId, 'b3');
  assert.equal(picked.endQuote, 'The final result.');
  assert.equal(highlightedText(viewport, picked), 'Results for the later group.\n\nThe first result. The first result.\n\nThe final result.');
});

test('the occurrence counts the same words that start before the selection', () => {
  const text = 'the model fails, and the model succeeds';
  assert.equal(occurrenceBefore(text, 'the model', 0), 0);
  assert.equal(occurrenceBefore(text, 'the model', text.lastIndexOf('the model')), 1);
});

test('a passage overlaps the highlights it shares words with, and only those', () => {
  const text = 'applied in increasingly flexible and task-agnostic ways for downstream transfer';
  const old = { quote: 'task-agnostic ways' };
  const touching = { quote: 'for downstream' };
  assert.deepEqual(overlapping(text, { quote: 'and task-agnostic ways for' }, [old, touching]), [old, touching]);
  assert.deepEqual(overlapping(text, { quote: 'agnostic' }, [old, touching]), [old]);
  assert.deepEqual(overlapping(text, { quote: 'increasingly flexible' }, [old, touching]), []);
});

test('the same words elsewhere in the paragraph are a different passage', () => {
  const text = 'the model fails, and the model succeeds';
  assert.deepEqual(overlapping(text, { quote: 'the model', occurrence: 1 }, [{ quote: 'the model', occurrence: 0 }]), []);
});

test('a highlight over others keeps their notes, and replaces none when the notes would not fit one', () => {
  const old = [{ id: 'a', note: 'First thought.' }, { id: 'b', note: '' }];
  assert.deepEqual(replacingHighlights('New thought.', old), { note: 'New thought.\n\nFirst thought.', replaced: old });
  const long = [{ id: 'c', note: 'x'.repeat(MAX_NOTE_LENGTH - 5) }];
  assert.deepEqual(replacingHighlights('New thought.', long), { note: 'New thought.', replaced: [] });
  assert.equal(replacingHighlights('New thought.', long, long[0]), null);
  assert.deepEqual(replacingHighlights('', [...old, ...long], old[0]), { note: 'First thought.', replaced: [] });
  assert.deepEqual(replacingHighlights('New thought.', old, old[0]), { note: 'New thought.\n\nFirst thought.', replaced: [old[1]] });
  // Saved again after its first answer was lost, a note is already there.
  assert.deepEqual(replacingHighlights('First thought.', old, old[0]), { note: 'First thought.', replaced: [old[1]] });
  assert.deepEqual(replacingHighlights('First thought.', old), { note: 'First thought.', replaced: old });
});

test('a selection into a later block keeps where it ends, and its saved range covers every block between', (t) => {
  // jsdom has no CSS namespace (the blocks are looked up by escaped id), and its NodeFilter lives on its window.
  if (typeof CSS === 'undefined') {
    Object.defineProperty(globalThis, 'CSS', { configurable: true, value: { escape: (value: string) => value } });
    t.after(() => Reflect.deleteProperty(globalThis, 'CSS'));
  }
  if (typeof NodeFilter === 'undefined') {
    Object.defineProperty(globalThis, 'NodeFilter', { configurable: true, value: (window as unknown as { NodeFilter: typeof NodeFilter }).NodeFilter });
    t.after(() => Reflect.deleteProperty(globalThis, 'NodeFilter'));
  }
  // Nor does jsdom lay out a range. These are the boxes the selection draws:
  // its first words, its last ones, and the empty box a range that ends where
  // a block starts leaves there.
  const RangeType = (window as unknown as { Range: typeof Range }).Range;
  if (!('getBoundingClientRect' in RangeType.prototype)) {
    Object.defineProperty(RangeType.prototype, 'getBoundingClientRect', { configurable: true, value: () => ({}) });
    t.after(() => Reflect.deleteProperty(RangeType.prototype, 'getBoundingClientRect'));
  }
  const drawn = Object.getOwnPropertyDescriptor(RangeType.prototype, 'getClientRects');
  Object.defineProperty(RangeType.prototype, 'getClientRects', {
    configurable: true,
    value: () => [
      { left: 10, top: 20, right: 110, bottom: 40, width: 100, height: 20 },
      { left: 10, top: 60, right: 60, bottom: 80, width: 50, height: 20 },
      { left: 10, top: 100, right: 10, bottom: 120, width: 0, height: 20 },
    ],
  });
  t.after(() => {
    if (drawn) Object.defineProperty(RangeType.prototype, 'getClientRects', drawn);
    else Reflect.deleteProperty(RangeType.prototype, 'getClientRects');
  });
  const root = document.createElement('div');
  root.innerHTML = '<p data-passage="b1">First block ends here.</p><p data-passage="b2">Middle block whole.</p><p data-passage="b3">Last block starts and goes on.</p>';
  document.body.append(root);
  t.after(() => root.remove());
  const [first, , last] = [...root.querySelectorAll('p')].map(block => block.firstChild!);
  const range = document.createRange();
  range.setStart(first, 6);
  range.setEnd(last, 17);

  const passage = passageFromRange(root, range);
  assert.equal(passage?.sectionId, 'b1');
  assert.equal(passage?.quote, 'block ends here.');
  assert.equal(passage?.endSectionId, 'b3');
  assert.equal(passage?.endQuote, 'Last block starts');
  assert.equal(annotationRange(root, passage)?.toString(), 'block ends here.Middle block whole.Last block starts');
  assert.equal(highlightedText(root, passage), 'block ends here.\n\nMiddle block whole.\n\nLast block starts');
  assert.equal(highlightedText(root, { ...passage, endSectionId: 'missing' }), null);
  const { left, top, right, bottom } = passage.anchor;
  assert.deepEqual({ left, top, right, bottom }, { left: 10, top: 20, right: 110, bottom: 80 }, 'the editor opens beside all of the selection, not over its later blocks');

  const outside = document.createElement('aside');
  outside.textContent = 'Outside the article.';
  root.after(outside);
  t.after(() => outside.remove());
  const boundary = document.createRange();
  const expectText = (text: string) => {
    const picked = passageFromRange(root, boundary);
    assert.ok(picked);
    assert.equal(passageClipboardText(picked.range), text, 'pending copy');
    assert.equal(highlightedText(root, picked), text, 'copy after restoring saved anchors');
  };
  boundary.setStart(first, 6);
  boundary.setEnd(root, 2);
  expectText('block ends here.\n\nMiddle block whole.');
  boundary.setEnd(outside.firstChild!, 7);
  expectText('block ends here.\n\nMiddle block whole.\n\nLast block starts and goes on.');
  boundary.setStart(root, 1);
  boundary.setEnd(last, 4);
  expectText('Middle block whole.\n\nLast');
  boundary.selectNodeContents(root);
  expectText('First block ends here.\n\nMiddle block whole.\n\nLast block starts and goes on.');
  boundary.selectNodeContents(outside);
  assert.equal(passageFromRange(root, boundary), null);

  const atBreak = document.createRange();
  atBreak.setStart(first, first.textContent!.length - 1);
  atBreak.setEnd(last, 0);
  const throughMiddle = passageFromRange(root, atBreak);
  assert.ok(throughMiddle);
  assert.equal(throughMiddle.quote, '.');
  assert.equal(throughMiddle.endQuote, 'Middle block whole.');
  assert.equal(highlightedText(root, throughMiddle), '.\n\nMiddle block whole.');

  atBreak.setStart(first, first.textContent!.length);
  atBreak.setEnd(last, 1);
  const fromMiddle = passageFromRange(root, atBreak);
  assert.ok(fromMiddle);
  assert.equal(fromMiddle.sectionId, 'b2');
  assert.equal(highlightedText(root, fromMiddle), 'Middle block whole.\n\nL');

  root.querySelector('[data-passage="b2"]')!.insertAdjacentHTML('afterend',
    '<div class="ft-equation"><span class="ft-math" data-tex="1/2"><math><mfrac><mn>1</mn><mn>2</mn></mfrac></math></span><button>Copy formula</button></div><figure><figcaption>Growth per cycle.</figcaption></figure>');
  assert.equal(highlightedText(root, passage), 'block ends here.\n\nMiddle block whole.\n\n1/2\n\nGrowth per cycle.\n\nLast block starts');

  const equation = root.querySelector<HTMLElement>('.ft-equation')!;
  equation.dataset.passage = 'equation';
  equation.innerHTML = '<div class="ft-equation-body" data-equation="\\[1/2\\]"><span class="ft-math" data-tex="1/2">12</span></div><span class="ft-label">(7)</span><button>Copy formula</button>';
  const throughEquation = document.createRange();
  throughEquation.setStart(first, 6);
  throughEquation.setEnd(equation.querySelector('.ft-label')!.firstChild!, 3);
  const numbered = passageFromRange(root, throughEquation);
  assert.ok(numbered);
  assert.equal(numbered.endSectionId, 'equation');
  assert.equal(numbered.endQuote, '\\[1/2\\] (7)');
  assert.equal(highlightedText(root, numbered), 'block ends here.\n\nMiddle block whole.\n\n1/2 (7)');

  root.querySelector('[data-passage="b2"]')!.innerHTML = 'Half is <span class="ft-math"><math><mfrac><mn>1</mn><mn>2</mn></mfrac></math></span>.';
  assert.match(highlightedText(root, { sectionId: 'b2', quote: 'Half is 12' }) ?? '', /^Half is <math><mfrac><mn>1<\/mn><mn>2<\/mn><\/mfrac><\/math>$/);

  const inside = document.createRange();
  inside.setStart(first, 6);
  inside.setEnd(first, 16);
  assert.equal(passageFromRange(root, inside)?.endSectionId, undefined, 'a selection inside one block names no end');

  const scroll = document.createElement('div');
  scroll.innerHTML = '<div data-reader-staged><p data-passage="b1">Staged words.</p></div>';
  root.dataset.readerCurrent = '';
  scroll.append(root);
  const whole = document.createRange();
  whole.selectNodeContents(scroll);
  const selected = passageFromRange(scroll, whole);
  assert.ok(selected && root.contains(selected.range.startContainer) && root.contains(selected.range.endContainer),
    'selecting the shared viewport clips both ends to its visible article');
});


test('a translated annotation follows its trusted source token without changing the saved quote', t => {
  const view = document.defaultView!;
  Object.assign(globalThis, { CSS: view.CSS, NodeFilter: view.NodeFilter });
  t.after(() => { Reflect.deleteProperty(globalThis, 'CSS'); Reflect.deleteProperty(globalThis, 'NodeFilter'); });
  const root = document.createElement('article');
  root.innerHTML = '<p data-passage="e:new:b2">Repeated words. <span data-source-passage="token-a">Las <strong>palabras</strong> traducidas.</span></p><p data-passage="e:new:b3">Las palabras traducidas.</p>';
  const scroll = document.createElement('div');
  scroll.className = 'ft-scroll';
  const staged = root.cloneNode(true) as HTMLElement;
  staged.dataset.readerStaged = '';
  root.dataset.readerCurrent = '';
  scroll.append(staged, root);
  const oldRange = document.createRange();
  oldRange.selectNodeContents(staged.querySelector('p')!);
  assert.equal(passageFromRange(scroll, oldRange), null, 'a previous selection in the parked revision cannot start a note');
  const saved = { sectionId: 'b1', quote: 'The original words.', sourcePassage: 'token-a' };
  assert.equal(annotationRange(scroll, saved)?.toString(), 'Las palabras traducidas.');
  assert.ok(root.contains(annotationRange(scroll, saved)?.startContainer ?? null));
  assert.equal(highlightedText(scroll, saved), 'Las palabras traducidas.');
  assert.equal(saved.quote, 'The original words.');
  assert.equal(highlightedParts(scroll, saved), null, 'its card keeps the words that were highlighted');
  assert.deepEqual(highlightedParts(scroll, { ...saved, quote: 'Las palabras traducidas.' }), ['Las palabras traducidas.']);
  assert.equal(annotationRange(scroll, { ...saved, sourcePassage: 'missing' }), null, 'the original positional anchor cannot identify edited text');
  assert.equal(annotationRange(scroll, { sectionId: 'e:old:b3', quote: 'Las palabras traducidas.' }), null, 'an earlier build cannot target a shifted paragraph by position');
  root.querySelector('p')!.insertAdjacentHTML('beforeend', '<span data-source-passage="token-a">Duplicate wrapper.</span>');
  assert.equal(annotationRange(scroll, saved), null, 'ambiguous wrappers are never guessed');
});
