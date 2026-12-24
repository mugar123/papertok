import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { classHighlighter, highlightTree } from '@lezer/highlight';
import { latex } from './latex-language.ts';

/**
 * An editor whose idle callbacks and animation frames wait in queues the test runs by hand, so
 * "after the idle work has finished" is a state the test reaches, not a time it waits for.
 * CodeMirror's own measuring keeps the window's frames; the plugin uses the global ones.
 * Without `idleCallbacks` the browser has no `requestIdleCallback`.
 */
function idleEditor(t: TestContext, doc: string, { idleCallbacks = true } = {}) {
  const pending = new Map<number, IdleRequestCallback>();
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  const { requestAnimationFrame: windowFrame, cancelAnimationFrame: windowCancelFrame } = globalThis;
  Object.assign(globalThis, {
    Window: window.Window,
    requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++next, callback); return next; },
    cancelAnimationFrame: (handle: number) => { frames.delete(handle); },
  });
  if (idleCallbacks) {
    Object.assign(globalThis, {
      requestIdleCallback: (callback: IdleRequestCallback) => { pending.set(++next, callback); return next; },
      cancelIdleCallback: (handle: number) => { pending.delete(handle); },
    });
  }
  Object.defineProperty(window.Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(window.Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new window.DOMRect() });
  const view = new EditorView({ state: EditorState.create({ doc, extensions: [latex()] }), parent: document.body });
  t.after(() => {
    view.destroy();
    for (const name of ['Window', 'requestIdleCallback', 'cancelIdleCallback']) Reflect.deleteProperty(globalThis, name);
    Object.assign(globalThis, { requestAnimationFrame: windowFrame, cancelAnimationFrame: windowCancelFrame });
    Reflect.deleteProperty(window.Range.prototype, 'getClientRects');
    Reflect.deleteProperty(window.Range.prototype, 'getBoundingClientRect');
  });
  const drain = <T>(queue: Map<number, (argument: T) => void>, argument: T) => {
    for (let runs = 0; queue.size; runs++) {
      assert.ok(runs < 100_000, 'work keeps rescheduling');
      const [handle, callback] = queue.entries().next().value!;
      queue.delete(handle);
      callback(argument);
    }
  };
  const idle = () => { drain(pending, { didTimeout: false, timeRemaining: () => 50 }); };
  const runFrames = () => { drain(frames, 0); };
  /** Put the end of the document on screen and let CodeMirror measure the new viewport. */
  const showEnd = async () => {
    view.dispatch({ selection: { anchor: view.state.doc.length }, scrollIntoView: true });
    await new Promise((resolve) => window.requestAnimationFrame(resolve));
    assert.ok(view.viewport.to === view.state.doc.length, 'the end of the document is in view');
  };
  return { view, idle, pending, runFrames, showEnd };
}

/** Check `done` until it holds, for at most `limit` ms. */
async function eventually(done: () => boolean, limit = 10_000) {
  const until = Date.now() + limit;
  while (!done() && Date.now() < until) await delay(20);
  return done();
}

/** Prose with inline math and a heading every 50 lines. */
function prose(lines: number, from = 0): string[] {
  return Array.from({ length: lines }, (_, index) => (from + index) % 50 === 0
    ? `\\section{Part ${from + index}}`
    : `Some prose with $x^2$ and \\textbf{bold} words, line ${from + index} of the paper.`);
}

/** The highlight classes of the tokens that cover exactly `text`, at its last occurrence or at `from`. */
function classesOf(view: EditorView, text: string, from = view.state.doc.toString().lastIndexOf(text)): string[] {
  assert.equal(view.state.sliceDoc(from, from + text.length), text, `${text} is in the document`);
  const classes: string[] = [];
  highlightTree(syntaxTree(view.state), classHighlighter, (start, end, style) => {
    if (start < from + text.length && end > from) classes.push(style);
  }, from, from + text.length);
  return classes;
}

const LATE_BLOCKS = [
  '\\begin{equation}',
  '  alpha + beta',
  '\\end{equation}',
  '\\begin{verbatim}',
  '  \\section{not a heading} $not math$',
  '\\end{verbatim}',
];

test('idle work parses a long document to its end, with math and verbatim state carried down to it', (t) => {
  const doc = [...prose(19_990), ...LATE_BLOCKS, ...prose(4, 19_996)].join('\n');
  const { view, idle } = idleEditor(t, doc);
  assert.equal(syntaxTreeAvailable(view.state), false, 'only the start is parsed when the editor opens');

  idle();

  assert.equal(syntaxTreeAvailable(view.state), true);
  assert.equal(syntaxTree(view.state).length, view.state.doc.length);
  assert.deepEqual(classesOf(view, 'alpha'), ['tok-variableName']);
  assert.deepEqual(classesOf(view, '  \\section{not a heading} $not math$'), ['tok-meta']);
});

test('after an edit near the start, idle work parses to the end again', (t) => {
  const doc = [...prose(19_990), ...LATE_BLOCKS].join('\n');
  const { view, idle } = idleEditor(t, doc);
  idle();

  view.dispatch({ changes: { from: 0, insert: '\\begin{verbatim}\n\\end{verbatim}\n' } });
  assert.equal(syntaxTreeAvailable(view.state), false, 'the edit leaves the text below the viewport unparsed');
  idle();

  assert.equal(syntaxTreeAvailable(view.state), true);
  assert.deepEqual(classesOf(view, 'alpha'), ['tok-variableName']);
});

test('a document above the size cap is parsed only a window past the visible text', (t) => {
  const doc = prose(45_000).join('\n');
  assert.ok(doc.length > 3_000_000, 'about 3 MB of source');
  const { view, idle } = idleEditor(t, doc);

  idle();

  assert.equal(syntaxTreeAvailable(view.state), false);
  assert.equal(syntaxTreeAvailable(view.state, view.viewport.to + 100_000), true, 'text well below the visible lines is parsed');
});

test('text scrolled into before idle work reaches it is coloured on the next frame', async (t) => {
  const { view, runFrames, showEnd } = idleEditor(t, prose(600).join('\n'));
  await showEnd();
  assert.deepEqual(classesOf(view, '\\textbf'), [], 'the new viewport has no tree yet');

  runFrames();

  assert.deepEqual(classesOf(view, '\\textbf'), ['tok-strong']);
});

test('without requestIdleCallback, the document is still parsed to its end', async (t) => {
  const { view } = idleEditor(t, prose(3_000).join('\n'), { idleCallbacks: false });
  assert.equal(typeof globalThis.requestIdleCallback, 'undefined');

  assert.equal(await eventually(() => syntaxTreeAvailable(view.state)), true);
});

test('a jump to the end of a document above the cap is coloured without parsing everything above it', async (t) => {
  const doc = prose(45_000).join('\n');
  const { view, runFrames, showEnd } = idleEditor(t, doc);
  const middle = view.state.doc.line(22_502).from + 'Some prose with $x^2$ and '.length;
  await showEnd();

  runFrames();

  // CodeMirror's own parser restarts at the visible text instead of reading 3 MB to get there.
  assert.equal(await eventually(() => classesOf(view, '\\textbf').length > 0), true);
  assert.deepEqual(classesOf(view, '\\textbf'), ['tok-strong']);
  assert.deepEqual(classesOf(view, '\\textbf', middle), [], 'the middle of the document is not parsed');
});

test('destroying the editor cancels its idle work', (t) => {
  const { view, pending } = idleEditor(t, prose(5_000).join('\n'));
  assert.ok(pending.size > 0);

  view.destroy();

  assert.equal(pending.size, 0);
});
