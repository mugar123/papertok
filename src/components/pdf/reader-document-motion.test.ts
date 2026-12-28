import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { captureReaderDocument, captureReaderPlace, replaceReaderDocument, undoTransition } from './reader-document-motion.ts';

function article(t: TestContext, reduced = false) {
  const root = document.createElement('div');
  document.body.append(root);
  t.after(() => root.remove());
  root.getBoundingClientRect = () => ({ top: 100, bottom: 700, left: 0, right: 600, width: 600, height: 600, x: 0, y: 100, toJSON() {} });
  t.mock.method(window, 'matchMedia', (media: string) => ({ matches: reduced, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }));
  const rows = (items: { text: string; top: number; height?: number; id?: string; tag?: string }[]) => {
    root.replaceChildren(...items.map((item, index) => {
      const paragraph = document.createElement(item.tag ?? 'p');
      paragraph.dataset.passage = item.id ?? String(index);
      paragraph.textContent = item.text;
      paragraph.getBoundingClientRect = () => ({ top: item.top - root.scrollTop, bottom: item.top - root.scrollTop + (item.height ?? 70), left: 0, right: 600, width: 600, height: item.height ?? 70, x: 0, y: item.top - root.scrollTop, toJSON() {} });
      return paragraph;
    }));
  };
  return { root, rows };
}

function passages(version: string, tags: string) {
  return tags.split(' ').map((tag, index) => ({ tag, text: `${version} ${index}`, top: 100 + 80 * index }));
}

const original = passages('Original', 'p p h2 p h3 p p p');
const translation = passages('Translation', 'p p p p h2 p p p h3 p p p p p p p');

for (const [direction, source, target, pairs] of [
  ['more passages', original, translation, [[1, 3], [4, 8], [6, 12], [7, 15]]],
  ['fewer passages', translation, original, [[3, 1], [8, 4], [12, 6], [15, 7]]],
] as const) {
  test(`translated sections with ${direction} keep the preface, heading, middle and last passage at their reading offset`, t => {
    const { rows, root } = article(t);
    for (const [from, to] of pairs) {
      rows(source);
      root.scrollTop = source[from].top - 80;
      const before = captureReaderDocument(root);
      rows(target);
      replaceReaderDocument(root, before, { transition: 'instant' })();
      assert.equal(root.children[to].getBoundingClientRect().top, 80, `from passage ${from} to ${to}`);
    }
  });
}

test('a different heading level or count preserves the passage ID and index fallbacks', t => {
  const { rows, root } = article(t);
  rows(original);
  root.scrollTop = original[6].top - 80;
  const before = captureReaderDocument(root);
  for (const tag of ['h2', 'p']) {
    const different = translation.map((item, index) => ({ ...item, tag: index === 8 ? tag : item.tag, id: `new-${index}` }));
    for (const sameId of [false, true]) {
      if (sameId) different[10].id = '6';
      rows(different);
      root.scrollTop = 0;
      replaceReaderDocument(root, before, { transition: 'instant' })();
      assert.equal(root.children[sameId ? 10 : 6].getBoundingClientRect().top, 80);
    }
  }
});

test('a passage that keeps its ID and words stays in place when every text around it repeats', t => {
  const { rows, root } = article(t);
  const place = (items: string[][]) => items.map(([tag, text, id], index) => ({ tag, text, id, top: 100 + 80 * index }));
  const source = [['h2', 'Checklist', 'h0'], ['p', 'Pending', 'b0'], ['p', 'Pending', 'b1'], ['p', 'Pending', 'b2'], ['p', 'Pending', 'b3'],
    ['h2', 'Checklist', 'h1'], ['p', 'Pending', 'b4']];
  // One edit turns the first paragraph into five; every other passage keeps its ID and words.
  const edited = [source[0], ...[0, 1, 2, 3, 4].map(n => ['p', `Done ${n}`, `n${n}`]), ...source.slice(2)];
  rows(place(source));
  root.scrollTop = 100 + 80 * 3 - 80;
  const before = captureReaderDocument(root);
  rows(place(edited));
  replaceReaderDocument(root, before, { transition: 'instant' })();
  assert.equal(root.children[7].getAttribute('data-passage'), 'b2');
  assert.equal(root.children[7].getBoundingClientRect().top, 80);
});

test('an unchanged passage or neighbour takes precedence over corresponding sections', t => {
  const { rows, root } = article(t);
  rows(original);
  root.scrollTop = original[6].top - 80;
  const before = captureReaderDocument(root);
  for (const match of [6, 5]) {
    rows(translation.map((item, index) => index === 9 ? { ...item, text: original[match].text } : item));
    replaceReaderDocument(root, before, { transition: 'instant' })();
    assert.equal(root.children[match === 6 ? 9 : 10].getBoundingClientRect().top, 80);
  }
});

test('a visit from the byline defers walking passages but preserves an interrupted revision fade', t => {
  const { rows, root } = article(t);
  rows(original);
  const reads = t.mock.method(root, 'querySelectorAll');
  const capture = captureReaderPlace(root);
  assert.equal(reads.mock.callCount(), 0, 'at the top of an unchanged paper there is no anchor to find');
  assert.deepEqual(capture().ordered, original.map(item => item.text));
  const block = root.children[1] as HTMLElement;
  block.dataset.revisionReveal = 'fade';
  block.style.opacity = '0.4';
  const during = captureReaderPlace(root);
  block.style.opacity = '1';
  assert.equal(during().fading.get(1), 0.4);
});

test('leaving text for the PDF reads only the visible anchor until a document snapshot is needed', t => {
  const { rows, root } = article(t);
  rows(original);
  root.scrollTop = original[6].top - 80;
  const reads: Element[] = [];
  const tagReads: Element[] = [];
  for (const element of root.children) {
    const text = element.textContent;
    const tag = element.localName;
    Object.defineProperty(element, 'textContent', { get: () => { reads.push(element); return text; } });
    Object.defineProperty(element, 'localName', { get: () => { tagReads.push(element); return tag; } });
  }
  const capture = captureReaderPlace(root);
  assert.deepEqual(reads, [root.children[6]]);
  assert.deepEqual(tagReads, []);
  assert.equal(capture().ordered.length, original.length);
  assert.equal(new Set(tagReads).size, original.length);
});

for (const transition of ['switch', 'instant'] as const) {
  test(`desktop comparison keeps a partially read passage visible when it shrinks and grows again (${transition})`, t => {
    const { root, rows } = article(t);
    const edited = [{ text: 'Expanded explanation', top: 400, height: 508 }, { text: 'Next', top: 920 }];
    rows(edited);
    root.scrollTop = 640;
    const before = captureReaderDocument(root);
    rows([{ text: 'Original explanation', top: 500, height: 58 }, { text: 'Next', top: 580 }]);
    replaceReaderDocument(root, before, { transition, comparison: true })();
    const shorter = root.children[0].getBoundingClientRect();
    assert.ok(shorter.top < 100 && shorter.bottom > 108);
    const back = captureReaderDocument(root);
    rows(edited);
    replaceReaderDocument(root, back, { transition, comparison: true })();
    assert.equal(root.scrollTop, 640);
  });
}

test('a longer translation keeps the passage at the reading position across different source IDs', t => {
  const { root, rows } = article(t);
  rows([{ text: 'Previous section', top: 100, id: 'a' }, { text: 'Original paragraph', top: 400, id: 'b' }, { text: 'Next section', top: 800, id: 'c' }]);
  root.scrollTop = 320;
  const before = captureReaderDocument(root);
  rows([{ text: 'Previous section', top: 100, id: 'x' }, { text: 'Un párrafo más largo con nuevas líneas', top: 460, height: 300, id: 'y' }, { text: 'Next section', top: 900, id: 'z' }]);
  const stop = replaceReaderDocument(root, before, { transition: 'instant' });
  assert.equal(root.scrollTop, 380);
  assert.equal(root.children[1].getBoundingClientRect().top, 80);
  stop();
});

test('unchanged text anchors correctly after an inserted section and at the top', t => {
  const { root, rows } = article(t);
  rows([{ text: 'Read this', top: 500 }]);
  root.scrollTop = 400;
  const before = captureReaderDocument(root);
  rows([{ text: 'Inserted', top: 100 }, { text: 'Read this', top: 700 }]);
  replaceReaderDocument(root, before, { transition: 'instant' })();
  assert.equal(root.scrollTop, 600);
  root.scrollTop = 0;
  const top = captureReaderDocument(root);
  rows([{ text: 'Translated opening', top: 100 }]);
  replaceReaderDocument(root, top, { transition: 'instant' })();
  assert.equal(root.scrollTop, 0);
});

test('only changed visible ink reveals and cleanup cannot leave a frozen mask', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root, rows } = article(t);
  rows([{ text: 'Unchanged', top: 100 }, { text: 'Old', top: 200 }, { text: 'Below the viewport', top: 900 }]);
  const before = captureReaderDocument(root);
  rows([{ text: 'Unchanged', top: 100 }, { text: 'Translated', top: 200 }, { text: 'Also translated', top: 900 }]);
  const stop = replaceReaderDocument(root, before, { transition: 'revision' });
  assert.deepEqual([...root.children].map(element => element.getAttribute('data-revision-reveal')), [null, 'sweep', null]);
  // Missing/stalled animation support still reaches the final unmasked state.
  t.mock.timers.tick(250);
  t.mock.timers.tick(800);
  assert.equal(root.querySelector('[data-revision-reveal]'), null);
  stop();
});

test('reduced motion fades, keyboard is instant, and nested lists reveal each passage once', t => {
  const { root, rows } = article(t, true);
  rows([{ text: 'Old', top: 100 }]);
  const before = captureReaderDocument(root);
  rows([{ text: 'New', top: 100 }]);
  const list = document.createElement('div');
  list.dataset.passage = 'list';
  list.append(root.firstElementChild!);
  root.append(list);
  const stop = replaceReaderDocument(root, before, { transition: 'revision' });
  assert.equal(list.dataset.revisionReveal, undefined);
  assert.equal(list.firstElementChild?.getAttribute('data-revision-reveal'), 'fade');
  stop();
  replaceReaderDocument(root, before, { transition: 'instant' })();
  assert.equal(root.querySelector('[data-revision-reveal]'), null);
});

test('a translated long paper reads each passage a bounded number of times', t => {
  const { root, rows } = article(t);
  const paragraphs = Array.from({ length: 800 }, (_, index) => ({ text: `Original passage ${index}`, top: 100 + index * 80 }));
  rows(paragraphs);
  root.scrollTop = 32000;
  const before = captureReaderDocument(root);
  rows(paragraphs.map((item, index) => ({ ...item, text: `Pasaje traducido ${index}`, top: 100 + index * 90 })));
  let reads = 0;
  for (const paragraph of root.children) {
    const text = paragraph.textContent;
    Object.defineProperty(paragraph, 'textContent', { configurable: true, get: () => { reads++; return text; } });
  }
  replaceReaderDocument(root, before, { transition: 'instant' })();
  assert.ok(reads < 8000, `the transition scanned passage text ${reads} times`);
  assert.equal(root.children[400].getBoundingClientRect().top, 100, 'the current passage keeps its reading position');
});


test('a revision measures the viewport and keeps the offscreen equations mounted', t => {
  const { root, rows } = article(t);
  const articles = Array.from({ length: 800 }, (_, index) => ({ text: `Original equation ${index}`, top: 100 + index * 80 }));
  let measured = 0;
  const countLayout = () => {
    for (const element of root.children) {
      const box = element.getBoundingClientRect.bind(element);
      element.getBoundingClientRect = () => { measured++; return box(); };
    }
  };
  rows(articles);
  countLayout();
  root.scrollTop = 32000;
  const before = captureReaderDocument(root);
  rows(articles.map((item, index) => ({ ...item, text: `Revised equation ${index}` })));
  countLayout();
  const stop = replaceReaderDocument(root, before, { transition: 'revision' });
  assert.equal(root.children.length, 800);
  assert.equal(root.children[400].getBoundingClientRect().top, 100);
  assert.equal(root.querySelectorAll('[data-revision-reveal]').length, 8);
  assert.ok(measured < 60, `measured ${measured} passage rectangles to restore one viewport`);
  stop();
});

test('a personal annotation uses the same bounded ink reveal as a text revision', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root, rows } = article(t);
  rows([{ text: 'Keep these words.', top: 100 }, { text: 'Other paragraph.', top: 220 }]);
  const before = captureReaderDocument(root);
  const paragraph = root.firstElementChild!;
  paragraph.innerHTML = '<span data-source-passage="annotation-a">Keep these words.</span>';
  const stop = replaceReaderDocument(root, before, { transition: 'revision' });
  assert.equal(paragraph.getAttribute('data-revision-reveal'), 'sweep');
  assert.equal(root.children[1].getAttribute('data-revision-reveal'), null);
  t.mock.timers.tick(250);
  t.mock.timers.tick(800);
  assert.equal(root.querySelector('[data-revision-reveal]'), null);
  stop();
  const noteOnly = captureReaderDocument(root);
  const stopNote = replaceReaderDocument(root, noteOnly, { transition: 'revision' });
  assert.equal(paragraph.getAttribute('data-revision-reveal'), null, 'unchanged highlighted words are not falsely presented as an edit');
  stopNote();
});

test('a fully translated revision preserves its paragraph when every generated anchor changes', t => {
  const { root, rows } = article(t);
  rows([{ text: 'Old first', top: 100, id: 'b0' }, { text: 'Old second', top: 400, id: 'b1' }]);
  root.scrollTop = 320;
  const before = captureReaderDocument(root);
  rows([{ text: 'Primero traducido', top: 100, id: 'e:new:b0' }, { text: 'Segundo más largo', top: 460, height: 300, id: 'e:new:b1' }]);
  replaceReaderDocument(root, before, { transition: 'instant' })();
  assert.equal(root.scrollTop, 380);
  assert.equal(root.children[1].getBoundingClientRect().top, 80);
});


test('all changed visible paragraphs reveal with bounded stagger', t => {
  const { root, rows } = article(t);
  rows(Array.from({ length: 6 }, (_, index) => ({ text: `Old ${index}`, top: 100 + index * 80 })));
  const before = captureReaderDocument(root);
  rows(Array.from({ length: 6 }, (_, index) => ({ text: `New ${index}`, top: 100 + index * 80 })));
  const stop = replaceReaderDocument(root, before, { transition: 'revision' });
  assert.equal(root.querySelectorAll('[data-revision-reveal="sweep"]').length, 6);
  assert.deepEqual([...root.querySelectorAll('p')].map(element => element.style.animationDelay), ['40ms', '80ms', '120ms', '160ms', '200ms', '200ms']);
  stop();
});

test('new headings use the summary title entrance and only prose receives its ink sweep', t => {
  const { root, rows } = article(t);
  rows([{ text: 'Old paragraph', top: 100 }]);
  const before = captureReaderDocument(root);
  rows([{ text: 'Explanation', top: 100 }, { text: 'New paragraph', top: 200 }, { text: 'E = mc²', top: 300 }]);
  const heading = document.createElement('h2');
  heading.dataset.passage = 'heading';
  heading.textContent = 'Explanation';
  heading.getBoundingClientRect = root.children[0].getBoundingClientRect;
  root.children[0].replaceWith(heading);
  const equation = document.createElement('div');
  equation.dataset.passage = 'equation';
  equation.textContent = 'E = mc²';
  equation.getBoundingClientRect = root.children[2].getBoundingClientRect;
  root.children[2].replaceWith(equation);
  const stop = replaceReaderDocument(root, before, { transition: 'revision' });
  assert.deepEqual([...root.children].map(element => element.getAttribute('data-revision-reveal')), ['heading', 'sweep', 'fade']);
  assert.equal(root.querySelector('p')?.style.animationDelay, '40ms', 'the title does not consume a paragraph stagger');
  stop();
  assert.equal(root.querySelector('[data-revision-reveal]'), null);
  assert.equal(root.querySelector('p')?.style.animationDelay, '');
});


test('manual comparisons keep changed text readable and do not animate unchanged or offscreen passages', t => {
  const { root, rows } = article(t);
  rows([{ text: 'Original', top: 100 }, { text: 'Unchanged', top: 200 }, { text: 'Offscreen', top: 900 }]);
  const before = captureReaderDocument(root);
  rows([{ text: 'Translated', top: 100 }, { text: 'Unchanged', top: 200 }, { text: 'Traducido', top: 900 }]);
  const runs: { frames: Keyframe[]; options: KeyframeAnimationOptions }[] = [];
  for (const paragraph of root.children) Object.assign(paragraph, { animate: (frames: Keyframe[], options: KeyframeAnimationOptions) => {
    runs.push({ frames, options });
    return { pause() {}, play() {}, cancel() {} };
  } });
  const stop = replaceReaderDocument(root, before, { transition: 'switch' });
  assert.equal(runs.length, 1);
  assert.ok(Number(runs[0].frames[0].opacity) >= 0.8, 'comparing versions never blanks the passage');
  assert.equal(runs[0].frames.at(-1)?.opacity, 1);
  assert.equal(runs[0].options.delay, 0, 'comparison has no staged wait');
  assert.equal(runs[0].frames.some(frame => frame.transform || frame.maskPosition), false);
  stop();
});

test('a changed equation waits in faint ink, and reduced-motion prose stays readable, while the first paint settles', t => {
  for (const reduced of [false, true]) {
    const { root, rows } = article(t, reduced);
    rows([{ text: 'Previous content', top: 100 }]);
    const before = captureReaderDocument(root);
    const passage = document.createElement(reduced ? 'p' : 'div');
    passage.dataset.passage = 'revised';
    passage.textContent = reduced ? 'Revised paragraph' : 'Revised equation';
    passage.getBoundingClientRect = root.children[0].getBoundingClientRect.bind(root.children[0]);
    root.replaceChildren(passage);
    let firstOpacity: Keyframe['opacity'];
    Object.assign(passage, { animate: (frames: Keyframe[]) => {
      firstOpacity = frames[0].opacity;
      return { pause() {}, play() {}, cancel() {} };
    } });
    const stop = replaceReaderDocument(root, before, { transition: 'revision' });
    assert.equal(passage.dataset.revisionReveal, 'fade');
    if (reduced) assert.ok(Number(firstOpacity) >= 0.7 && Number(firstOpacity) < 1, 'with reduced motion the ink is readable on the paused frame');
    else assert.ok(Number(firstOpacity) > 0 && Number(firstOpacity) < 0.5, 'an equation is in its place, faint, as the prose written around it is');
    stop();
  }
});

test('a cold revision paints its waiting ink before starting and cleans up from its actual start', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root, rows } = article(t);
  let nextFrame: FrameRequestCallback | undefined;
  t.mock.method(globalThis, 'requestAnimationFrame', (callback: FrameRequestCallback) => { nextFrame = callback; return 1; });
  t.mock.method(globalThis, 'cancelAnimationFrame', () => {});
  rows([{ text: 'Original', top: 100 }]);
  const before = captureReaderDocument(root);
  rows([{ text: 'Translated', top: 100 }]);
  const stop = replaceReaderDocument(root, before, { transition: 'revision' });
  const paragraph = root.firstElementChild!;
  assert.equal(paragraph.getAttribute('data-revision-reveal'), 'sweep');
  nextFrame?.(0);
  t.mock.timers.tick(500);
  assert.equal(paragraph.hasAttribute('data-revision-running'), false, 'the first paint gets the full frame');
  nextFrame?.(500);
  assert.equal(paragraph.hasAttribute('data-revision-running'), true);
  t.mock.timers.tick(650);
  assert.equal(paragraph.getAttribute('data-revision-reveal'), 'sweep', 'a late first paint cannot shorten the reveal');
  t.mock.timers.tick(250);
  assert.equal(paragraph.hasAttribute('data-revision-reveal'), false);
  assert.equal(paragraph.hasAttribute('data-revision-running'), false);
  stop();
});

test('a comparison starts with legible ink after a faint revision or a completed fade awaiting cleanup', t => {
  const { root, rows } = article(t);
  rows([{ text: 'Writing', top: 100 }, { text: 'Finished', top: 200 }]);
  for (const [index, opacity] of ['0.2', '1'].entries()) {
    const block = root.children[index] as HTMLElement;
    block.dataset.revisionReveal = 'fade';
    block.style.opacity = opacity;
  }
  const before = captureReaderDocument(root);
  rows([{ text: 'New ink', top: 100 }, { text: 'Another change', top: 200 }]);
  const starts: Keyframe['opacity'][] = [];
  for (const block of root.children) {
    Object.assign(block, { animate: (frames: Keyframe[]) => {
      starts.push(frames[0].opacity);
      return { pause() {}, play() {}, cancel() {} };
    } });
  }
  replaceReaderDocument(root, before, { transition: 'switch', comparison: true })();
  assert.deepEqual(starts, [0.8, 0.8]);
});

test('interrupting a comparison continues from the visible ink instead of fading again from the start', t => {
  const { root, rows } = article(t);
  rows([{ text: 'My version', top: 100 }]);
  const paragraph = root.firstElementChild as HTMLElement;
  paragraph.dataset.revisionReveal = 'fade';
  paragraph.style.opacity = '0.94';
  const before = captureReaderDocument(root);
  rows([{ text: 'Original', top: 100 }]);
  let firstOpacity: Keyframe['opacity'];
  Object.assign(root.firstElementChild!, { animate: (frames: Keyframe[]) => {
    firstOpacity = frames[0].opacity;
    return { pause() {}, play() {}, cancel() {} };
  } });
  const stop = replaceReaderDocument(root, before, { transition: 'switch' });
  assert.equal(firstOpacity, 0.94);
  stop();
});

test('Undo restores readable ink without replaying the forward writing sweep, and cancellation releases it', t => {
  const { root, rows } = article(t);
  rows([{ text: 'Translated text', top: 100 }, { text: 'Unchanged', top: 200 }]);
  const before = captureReaderDocument(root);
  rows([{ text: 'Original text', top: 100 }, { text: 'Unchanged', top: 200 }]);
  const runs: { frames: Keyframe[]; options: KeyframeAnimationOptions }[] = [];
  let cancelled = 0;
  for (const paragraph of root.children) Object.assign(paragraph, { animate: (frames: Keyframe[], options: KeyframeAnimationOptions) => {
    runs.push({ frames, options });
    return { pause() {}, play() {}, cancel() { cancelled++; } };
  } });
  const stop = replaceReaderDocument(root, before, { transition: 'revert' });
  assert.equal(runs.length, 1);
  assert.ok(Number(runs[0].frames[0].opacity) > 0.5, 'the restored words never disappear');
  assert.equal(runs[0].frames.at(-1)?.opacity, 1);
  assert.equal(runs[0].frames.some(frame => frame.transform || frame.maskPosition), false);
  assert.equal(root.firstElementChild!.getAttribute('data-revision-reveal'), 'fade');
  stop();
  assert.equal(cancelled, 1);
  assert.equal(root.querySelector('[data-revision-reveal]'), null);
  assert.equal(root.firstElementChild!.textContent, 'Original text');
});

/** Frames painted on demand: each call runs the callbacks requested since the last one. */
function frames(t: TestContext) {
  const pending = new Map<number, FrameRequestCallback>();
  let next = 0;
  t.mock.method(globalThis, 'requestAnimationFrame', (callback: FrameRequestCallback) => { pending.set(++next, callback); return next; });
  t.mock.method(globalThis, 'cancelAnimationFrame', (id: number) => { pending.delete(id); });
  return () => {
    const due = [...pending.values()];
    pending.clear();
    due.forEach(callback => callback(0));
  };
}

test('Undo washes only the restored passages in view, from its first painted frame, and clears the wash on its own bounded clock', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const paint = frames(t);
  const { root, rows } = article(t);
  rows([{ text: 'Unchanged', top: 100 }, { text: 'Translated text', top: 200 }, { text: 'Translated below', top: 900 }]);
  const before = captureReaderDocument(root);
  rows([{ text: 'Unchanged', top: 100 }, { text: 'Original text', top: 200 }, { text: 'Original below', top: 900 }]);
  const stop = replaceReaderDocument(root, before, { transition: 'revert' });
  const [unchanged, restored, below] = [...root.children] as HTMLElement[];
  assert.equal(restored.dataset.restored, '', 'the wash is at rest while the first frame is painted');
  assert.equal(unchanged.hasAttribute('data-restored'), false, 'retained text is not presented as restored');
  assert.equal(below.hasAttribute('data-restored'), false, 'a restored passage out of view is neither washed nor scrolled to');
  assert.equal(root.querySelector('[data-seam]'), null, 'text replaced in place leaves no seam');
  paint();
  paint();
  assert.equal(restored.dataset.restored, 'running');
  t.mock.timers.tick(600);
  assert.equal(restored.hasAttribute('data-revision-reveal'), false, 'the ink settles on its own clock');
  assert.equal(restored.dataset.restored, 'running', 'the wash outlasts the ink');
  t.mock.timers.tick(900);
  assert.equal(root.querySelector('[data-restored]'), null, 'a stalled animation cannot leave the wash behind');
  assert.equal(restored.textContent, 'Original text');
  stop();
});

test('interrupting Undo clears its wash and its seam at once, before or after the first paint', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const paint = frames(t);
  for (const painted of [false, true]) {
    const { root, rows } = article(t);
    rows([{ text: 'Kept above', top: 100 }, { text: 'Added', top: 200 }, { text: 'Kept below', top: 300 }, { text: 'Rewritten', top: 400 }]);
    const before = captureReaderDocument(root);
    rows([{ text: 'Kept above', top: 100 }, { text: 'Kept below', top: 200 }, { text: 'Restored', top: 300 }]);
    const stop = replaceReaderDocument(root, before, { transition: 'revert' });
    assert.ok(root.querySelector('[data-restored]') && root.querySelector('[data-seam]'), 'one Undo can both restore text and take text out');
    if (painted) { paint(); paint(); }
    stop();
    assert.equal(root.querySelector('[data-restored]'), null);
    assert.equal(root.querySelector('[data-seam]'), null);
    assert.equal((root.children[1] as HTMLElement).style.getPropertyValue('--seam-top'), '');
    assert.equal(root.querySelector('[data-revision-reveal]'), null);
    root.remove();
  }
});

test('keyboard Undo, version comparisons and new revisions carry no restored wash', t => {
  for (const transition of ['instant', 'switch', 'revision'] as const) {
    const { root, rows } = article(t);
    rows([{ text: 'Before', top: 100 }]);
    const before = captureReaderDocument(root);
    rows([{ text: 'After', top: 100 }]);
    const stop = replaceReaderDocument(root, before, { transition });
    assert.equal(root.querySelector('[data-restored]'), null, transition);
    stop();
    root.remove();
  }
});

test('reduced motion keeps the restored wash, which only changes opacity', t => {
  const { root, rows } = article(t, true);
  rows([{ text: 'Rewritten', top: 100 }]);
  const before = captureReaderDocument(root);
  rows([{ text: 'Restored', top: 100 }]);
  const stop = replaceReaderDocument(root, before, { transition: 'revert' });
  assert.equal(root.firstElementChild?.getAttribute('data-restored'), '');
  assert.equal(root.firstElementChild?.getAttribute('data-revision-reveal'), 'fade');
  stop();
});

/** Where a seam's 2px rule lies, from the passage that draws it. */
const seamAt = (host: HTMLElement) => host.getBoundingClientRect().top + parseFloat(host.style.getPropertyValue('--seam-top'));

test('Undo that only takes out a visible added passage marks the gap where it was, over no words, and lets the mark go', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const paint = frames(t);
  const { root, rows } = article(t);
  rows([{ text: 'Introduction', top: 100 }, { text: 'Explanation by the agent', top: 200 }, { text: 'Next paragraph', top: 300 }]);
  const before = captureReaderDocument(root);
  rows([{ text: 'Introduction', top: 100 }, { text: 'Next paragraph', top: 200 }]);
  const [introduction, next] = [...root.children] as HTMLElement[];
  next.setAttribute('data-landed', '');
  const stop = replaceReaderDocument(root, before, { transition: 'revert' });
  assert.equal(root.querySelector('[data-restored]'), null, 'the passages around it are not washed');
  assert.equal(next.dataset.seam, '', 'the seam is there on the first painted frame');
  assert.equal(introduction.hasAttribute('data-seam'), false);
  assert.equal(next.hasAttribute('data-landed'), false, 'an old landing gives the passage back for the seam');
  const seam = seamAt(next);
  const gap = { top: introduction.getBoundingClientRect().bottom, bottom: next.getBoundingClientRect().top };
  assert.ok(seam > gap.top && seam + 2 < gap.bottom, `the rule (${seam}px) lies in the gap (${gap.top}–${gap.bottom}px), over no words`);
  assert.ok(Math.abs(seam + 1 - (gap.top + gap.bottom) / 2) <= 1, 'halfway across it');
  paint();
  paint();
  assert.equal(next.dataset.seam, 'running');
  t.mock.timers.tick(1500);
  assert.equal(root.querySelector('[data-seam]'), null, 'a stalled animation cannot leave the seam behind');
  assert.equal(next.style.getPropertyValue('--seam-top'), '');
  stop();
});

test('a passage Undo takes out of view leaves no seam, below the reading position or above it', t => {
  {
    const { root, rows } = article(t);
    rows([{ text: 'Reading here', top: 100 }, { text: 'Last line in view', top: 620 }, { text: 'Explanation below', top: 800 }, { text: 'After it', top: 900 }]);
    const before = captureReaderDocument(root);
    rows([{ text: 'Reading here', top: 100 }, { text: 'Last line in view', top: 620 }, { text: 'After it', top: 800 }]);
    const stop = replaceReaderDocument(root, before, { transition: 'revert' });
    assert.equal(root.querySelector('[data-seam]'), null, 'closed under the bottom of the view');
    stop();
    root.remove();
  }
  {
    const { root, rows } = article(t);
    rows([{ text: 'Opening', top: 100 }, { text: 'Explanation above', top: 200, height: 470 }, { text: 'Reading here', top: 700 }, { text: 'Further on', top: 800 }]);
    root.scrollTop = 600;
    const before = captureReaderDocument(root);
    rows([{ text: 'Opening', top: 100 }, { text: 'Reading here', top: 200 }, { text: 'Further on', top: 300 }]);
    const stop = replaceReaderDocument(root, before, { transition: 'revert' });
    assert.equal(root.children[1].getBoundingClientRect().top, 100, 'the passage being read stays where it was');
    assert.equal(root.querySelector('[data-seam]'), null, 'closed above the top of the view');
    stop();
  }
});

test('keyboard Undo takes a passage out with no seam, and Reduce Motion keeps the seam', t => {
  for (const [transition, reduced] of [['instant', false], ['revert', true]] as const) {
    const { root, rows } = article(t, reduced);
    rows([{ text: 'Introduction', top: 100 }, { text: 'Explanation by the agent', top: 200 }, { text: 'Next paragraph', top: 300 }]);
    const before = captureReaderDocument(root);
    rows([{ text: 'Introduction', top: 100 }, { text: 'Next paragraph', top: 200 }]);
    const stop = replaceReaderDocument(root, before, { transition });
    assert.equal(root.children[1].getAttribute('data-seam'), transition === 'instant' ? null : '', transition);
    stop();
    root.remove();
  }
});

test('beside an equation that clips, the seam is drawn by the passage before the gap', t => {
  const { root, rows } = article(t);
  rows([{ text: 'Introduction', top: 100 }, { text: 'Explanation by the agent', top: 200 }, { text: 'E = mc²', top: 300 }]);
  const before = captureReaderDocument(root);
  rows([{ text: 'Introduction', top: 100 }, { text: 'E = mc²', top: 200 }]);
  const [introduction, equation] = [...root.children] as HTMLElement[];
  equation.style.overflowY = 'hidden';
  const stop = replaceReaderDocument(root, before, { transition: 'revert' });
  assert.equal(equation.hasAttribute('data-seam'), false);
  assert.equal(introduction.dataset.seam, '');
  const seam = seamAt(introduction);
  assert.ok(seam > introduction.getBoundingClientRect().bottom && seam + 2 < equation.getBoundingClientRect().top, 'still in the gap');
  stop();
});

test('undoing a note washes the passage whose marks changed and replaces a landing still on it', t => {
  const { root, rows } = article(t);
  rows([{ text: 'Highlighted words.', top: 100 }, { text: 'Kept highlight.', top: 220 }]);
  const [noted, kept] = [...root.children] as HTMLElement[];
  noted.innerHTML = '<span data-source-passage="note-a">Highlighted words.</span>';
  kept.innerHTML = '<span data-source-passage="note-b">Kept highlight.</span>';
  noted.setAttribute('data-landed', '');
  const before = captureReaderDocument(root);
  noted.textContent = 'Highlighted words.';
  const stop = replaceReaderDocument(root, before, { transition: 'revert' });
  assert.equal(noted.dataset.restored, '');
  assert.equal(noted.hasAttribute('data-landed'), false, 'the landing gives way to the restored wash');
  assert.equal(kept.hasAttribute('data-restored'), false, 'an unchanged highlight is not presented as restored');
  stop();
});

test('only the version an Undo restores, in its paper, arrives with the Undo motion', () => {
  const build = (id: string) => ({ source: 'editor' as const, sourceUrl: `papertok-editor://${id}` });
  const original = { source: 'arxiv' as const, sourceUrl: 'https://arxiv.org/html/2612.00001' };
  assert.equal(undoTransition('revert', build('b1'), { paper: 'p', build: 'b1' }, 'p'), 'revert');
  assert.equal(undoTransition('revert', original, { paper: 'p', build: null }, 'p'), 'revert', 'Undo back to the published original');
  assert.equal(undoTransition('revert', build('b2'), { paper: 'p', build: 'b1' }, 'p'), 'instant', 'a build read later is not the restored one');
  assert.equal(undoTransition('revert', build('b1'), { paper: 'p', build: null }, 'p'), 'instant');
  assert.equal(undoTransition('revert', original, { paper: 'p', build: null }, 'q'), 'instant', 'another paper is never shown as restored');
  assert.equal(undoTransition('revert', build('b1'), null, 'p'), 'instant');
  assert.equal(undoTransition('revert', null, { paper: 'p', build: null }, 'p'), 'instant');
  for (const transition of ['instant', 'switch', 'revision'] as const) {
    assert.equal(undoTransition(transition, build('b2'), { paper: 'p', build: 'b1' }, 'p'), transition);
  }
});

type Box = { top: number; height: number };
const rect = ({ top, height }: Box) => ({ top, bottom: top + height, left: 0, right: 600, width: 600, height, x: 0, y: top, toJSON() {} });
type Drawn = { text: string; box: Box } | { image: Box; caption?: { text: string; box: Box } } | { equation: string; box: Box };

/** An article as full-text-article.tsx draws it: a figure's passage is its caption, and its image is no passage at all. */
function draw(root: HTMLElement, items: Drawn[]) {
  root.replaceChildren(...items.map((item, index) => {
    if ('text' in item || 'equation' in item) {
      const block = document.createElement('text' in item ? 'p' : 'div');
      // An equation without its source is drawn but is no passage, and clips what overflows it.
      if ('text' in item) block.dataset.passage = String(index);
      else block.style.overflowY = 'hidden';
      block.textContent = 'text' in item ? item.text : item.equation;
      block.getBoundingClientRect = () => rect(item.box);
      return block;
    }
    const figure = document.createElement('figure');
    const image = document.createElement('img');
    image.getBoundingClientRect = () => rect(item.image);
    figure.append(image);
    const { caption } = item;
    if (caption) {
      const figcaption = document.createElement('figcaption');
      figcaption.dataset.passage = `${index}:caption`;
      figcaption.textContent = caption.text;
      figcaption.getBoundingClientRect = () => rect(caption.box);
      figure.append(figcaption);
    }
    const end = caption ? caption.box.top + caption.box.height : item.image.top + item.image.height;
    figure.getBoundingClientRect = () => rect({ top: item.image.top, height: end - item.image.top });
    return figure;
  }));
}

test('Undo that takes out text just before a figure marks the gap above the figure, never across its image, with or without a caption', t => {
  for (const captioned of [true, false]) {
    const { root } = article(t);
    const caption = (top: number) => captioned ? { text: 'Figure 1: The measured spectrum.', box: { top, height: 30 } } : undefined;
    draw(root, [
      { text: 'The setup is described first.', box: { top: 100, height: 70 } },
      { text: 'An added explanation of the setup.', box: { top: 190, height: 90 } },
      { image: { top: 300, height: 300 }, caption: caption(610) },
      { text: 'The results follow.', box: { top: 660, height: 70 } },
    ]);
    const before = captureReaderDocument(root);
    draw(root, [
      { text: 'The setup is described first.', box: { top: 100, height: 70 } },
      { image: { top: 190, height: 300 }, caption: caption(500) },
      { text: 'The results follow.', box: { top: 550, height: 70 } },
    ]);
    const stop = replaceReaderDocument(root, before, { transition: 'revert' });
    const label = captioned ? 'with a caption' : 'without a caption';
    const hosts = root.querySelectorAll<HTMLElement>('[data-seam]');
    assert.equal(hosts.length, 1, label);
    const seam = seamAt(hosts[0]);
    assert.ok(seam >= 170 && seam + 2 <= 190, `${label}: the rule (${seam}–${seam + 2}px) lies between the paragraph (ends at 170px) and the figure (starts at 190px)`);
    assert.equal(root.querySelector('[data-restored]'), null, `${label}: the figure and the paragraphs are not washed`);
    stop();
    root.remove();
  }
});

test('Undo that takes out text just after a figure without a caption marks the gap below the figure', t => {
  const { root } = article(t);
  draw(root, [
    { text: 'The setup is described first.', box: { top: 100, height: 70 } },
    { image: { top: 190, height: 300 } },
    { text: 'An added explanation of the figure.', box: { top: 510, height: 90 } },
    { text: 'The results follow.', box: { top: 620, height: 70 } },
  ]);
  const before = captureReaderDocument(root);
  draw(root, [
    { text: 'The setup is described first.', box: { top: 100, height: 70 } },
    { image: { top: 190, height: 300 } },
    { text: 'The results follow.', box: { top: 510, height: 70 } },
  ]);
  const stop = replaceReaderDocument(root, before, { transition: 'revert' });
  const hosts = root.querySelectorAll<HTMLElement>('[data-seam]');
  assert.equal(hosts.length, 1);
  const seam = seamAt(hosts[0]);
  assert.ok(seam >= 490 && seam + 2 <= 510, `the rule (${seam}–${seam + 2}px) lies between the figure (ends at 490px) and the paragraph (starts at 510px)`);
  stop();
});

test('Undo marks the gap where text was taken out between two groups of blocks, or inside one', t => {
  const { root } = article(t);
  /** Draws `items` in groups of `size` blocks, as a long text is (article-groups.ts). */
  const grouped = (size: number, items: Drawn[]) => {
    draw(root, items);
    const blocks = [...root.children] as HTMLElement[];
    root.replaceChildren();
    for (let start = 0; start < blocks.length; start += size) {
      const group = document.createElement('div');
      group.className = 'ft-group';
      group.append(...blocks.slice(start, start + size));
      const edge = blocks[Math.min(start + size, blocks.length) - 1].getBoundingClientRect().bottom;
      const top = blocks[start].getBoundingClientRect().top;
      group.getBoundingClientRect = () => rect({ top, height: edge - top });
      root.append(group);
    }
  };
  for (const size of [1, 2, 4]) {
    grouped(size, [
      { image: { top: 100, height: 70 } },
      { text: 'The setup is described first.', box: { top: 190, height: 70 } },
      { text: 'An added explanation of the setup.', box: { top: 280, height: 90 } },
      { equation: 'E = mc²', box: { top: 390, height: 60 } },
      { text: 'The results follow.', box: { top: 470, height: 70 } },
    ]);
    const before = captureReaderDocument(root);
    grouped(size, [
      { image: { top: 100, height: 70 } },
      { text: 'The setup is described first.', box: { top: 190, height: 70 } },
      { equation: 'E = mc²', box: { top: 280, height: 60 } },
      { text: 'The results follow.', box: { top: 360, height: 70 } },
    ]);
    const stop = replaceReaderDocument(root, before, { transition: 'revert' });
    const hosts = root.querySelectorAll<HTMLElement>('[data-seam]');
    assert.equal(hosts.length, 1, `groups of ${size}`);
    assert.equal(hosts[0].textContent, 'The setup is described first.');
    const seam = seamAt(hosts[0]);
    assert.ok(seam >= 260 && seam + 2 <= 280, `groups of ${size}: the rule (${seam}–${seam + 2}px) lies between the paragraph (ends at 260px) and the equation (starts at 280px)`);
    stop();
  }
});

test('beside an equation drawn without its source, which clips, the seam stays in the gap and is drawn by the paragraph', t => {
  const { root } = article(t);
  draw(root, [
    { text: 'The setup is described first.', box: { top: 100, height: 70 } },
    { text: 'An added explanation of the equation.', box: { top: 190, height: 90 } },
    { equation: 'E = mc²', box: { top: 300, height: 60 } },
    { text: 'The results follow.', box: { top: 380, height: 70 } },
  ]);
  const before = captureReaderDocument(root);
  draw(root, [
    { text: 'The setup is described first.', box: { top: 100, height: 70 } },
    { equation: 'E = mc²', box: { top: 190, height: 60 } },
    { text: 'The results follow.', box: { top: 270, height: 70 } },
  ]);
  const stop = replaceReaderDocument(root, before, { transition: 'revert' });
  const [paragraph, equation] = [...root.children] as HTMLElement[];
  assert.equal(equation.hasAttribute('data-seam'), false, 'an equation that clips cannot draw it');
  assert.equal(paragraph.dataset.seam, '');
  const seam = seamAt(paragraph);
  assert.ok(seam >= 170 && seam + 2 <= 190, `the rule (${seam}–${seam + 2}px) lies between the paragraph (ends at 170px) and the equation (starts at 190px)`);
  stop();
});

/** The parts full-text-article.tsx draws, the body's blocks in a group and notes and references after it. */
function drawArticle(root: HTMLElement, body: { text: string; box: Box }[]) {
  root.innerHTML = `<article class="ft-article">
    <section class="ft-abstract"><div lang="en"><p data-passage="a0">The abstract.</p></div></section>
    <div lang="en"><div class="ft-group">${body.map(({ text }, index) => `<p data-passage="b${index}">${text}</p>`).join('')}</div></div>
    <section class="ft-notes"><ol><li>A note.</li></ol></section>
    <section class="ft-references"><ol><li>A reference.</li></ol></section>
  </article>`;
  const top = body[0].box.top;
  const end = body.at(-1)!.box;
  const place = (selector: string, box: Box) => { root.querySelector(selector)!.getBoundingClientRect = () => rect(box); };
  place('.ft-abstract', { top: 100, height: 70 });
  place('[data-passage="a0"]', { top: 100, height: 70 });
  place('.ft-article > div', { top, height: end.top + end.height - top });
  place('.ft-group', { top, height: end.top + end.height - top });
  body.forEach(({ box }, index) => place(`[data-passage="b${index}"]`, box));
}

test('Undo that takes out the first paragraph of a grouped body marks the gap between the abstract and the body', t => {
  const { root } = article(t);
  drawArticle(root, [
    { text: 'An added opening.', box: { top: 190, height: 90 } },
    { text: 'The introduction.', box: { top: 300, height: 70 } },
    { text: 'The setup.', box: { top: 390, height: 70 } },
  ]);
  const before = captureReaderDocument(root);
  assert.deepEqual(before.between, [0, 0, 0, 0], 'the notes and references do not stand between the abstract and the body');
  drawArticle(root, [
    { text: 'The introduction.', box: { top: 190, height: 70 } },
    { text: 'The setup.', box: { top: 280, height: 70 } },
  ]);
  const stop = replaceReaderDocument(root, before, { transition: 'revert' });
  const hosts = root.querySelectorAll<HTMLElement>('[data-seam]');
  assert.equal(hosts.length, 1);
  const seam = seamAt(hosts[0]);
  assert.ok(seam >= 170 && seam + 2 <= 190, `the rule (${seam}–${seam + 2}px) lies between the abstract (ends at 170px) and the body (starts at 190px)`);
  stop();
  assert.equal(root.querySelector('[data-seam]'), null);
});

test('switching versions lays out the groups around the passage read before measuring where it stands', t => {
  const paint = frames(t);
  const { root } = article(t);
  Object.defineProperty(root, 'clientHeight', { value: 600 });
  const real = new Set<Element>();
  /** Fifteen groups of eight 100px blocks. Each counts as 500px tall until it has been laid out. */
  const drawGroups = () => {
    root.innerHTML = `<article class="ft-article"><div lang="en">${Array.from({ length: 15 }, (_, group) =>
      `<div class="ft-group">${Array.from({ length: 8 }, (_, block) => `<p data-passage="b${group * 8 + block}">Paragraph ${group * 8 + block}</p>`).join('')}</div>`).join('')}</div></article>`;
    const groups = [...root.querySelectorAll<HTMLElement>('.ft-group')];
    const height = (group: HTMLElement) => {
      if ('near' in group.dataset) real.add(group);
      return real.has(group) ? 800 : 500;
    };
    const top = (index: number) => groups.slice(0, index).reduce((sum, group) => sum + height(group), 100 - root.scrollTop);
    groups.forEach((group, index) => {
      group.getBoundingClientRect = () => rect({ top: top(index), height: height(group) });
      [...group.children].forEach((block, place) => {
        block.getBoundingClientRect = () => rect({ top: top(index) + place * height(group) / 8, height: height(group) / 8 });
      });
    });
    return groups;
  };
  drawGroups().forEach(group => real.add(group));
  root.scrollTop = 7 * 800 + 230;
  const before = captureReaderDocument(root);
  assert.equal(before.passage, 'b58');
  assert.equal(before.offset, -30);

  const groups = drawGroups();
  replaceReaderDocument(root, before, { transition: 'instant', comparison: true });
  const near = groups.flatMap((group, index) => 'near' in group.dataset ? [index] : []);
  assert.ok([6, 7, 8].every(index => near.includes(index)), `the passage's group and those beside it are laid out, not only ${near}`);
  assert.ok(near.length < groups.length, 'the rest of the paper is not');
  const offset = () => root.querySelector('[data-passage="b58"]')!.getBoundingClientRect().top - 100;
  assert.equal(offset(), -30);
  paint();
  paint();
  assert.equal(root.querySelector('[data-near]'), null);
  assert.equal(offset(), -30, 'the next frames do not move it');
});
