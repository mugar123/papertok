import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import type { EditorBuild, EditorReaderBuild } from '../models/latex-editor.ts';
import { createEditorLiveBuild, type EditorLiveBuildState } from './editor-live-build.ts';
import { latexEditor } from './latex-editor.ts';

const scope = { uid: 'qa-account', paperKey: 'qa-paper' };
const metadata = (source: string, current = source): EditorReaderBuild => ({
  buildId: `pdf-${source}`, builtAt: '2026-12-02T12:00:00Z', sourceRevision: source,
  currentSourceRevision: current, stale: source !== current, rootFile: 'main.tex', source: 'import', textAvailable: true,
});
// A record from before PDF-only versions, or a damaged one: no Reader text and no conversion error, so
// the Mac app describes it with its rebuild hint and does not call it PDF only.
const oldRecord = (source: string): EditorReaderBuild => ({ ...metadata(source), textAvailable: false, readerError: 'Rebuild this source to create native reader text.' });
const success = (source: string): EditorBuild => ({ success: true, log: '', buildId: `pdf-${source}`, sourceRevision: source });
const native: EditorReaderBuild = {
  ...metadata('text'), buildId: 'native', rootFile: 'papertok-reader-text', source: 'reader', hasPdf: false,
};
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() {
  let resolve: (value: T) => void = () => { throw new Error('Uninitialized promise'); };
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
afterEach(() => mock.restoreAll());
beforeEach(() => {
  mock.method(latexEditor, 'sourceState', async () => {
    const latest = await latexEditor.readerLatest(scope);
    return latest ? { rootFile: latest.rootFile, revision: latest.currentSourceRevision } : null;
  });
});


test('agent saves do not compile intermediate source or announce its failures before the turn ends', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest = metadata('old');
  const shown: string[] = [];
  const states: EditorLiveBuildState[] = [];
  mock.method(latexEditor, 'readerLatest', async () => latest);
  const builds = mock.method(latexEditor, 'build', async () => {
    if (latest.currentSourceRevision !== 'finished') return { success: false, log: 'Incomplete document' };
    latest = metadata('finished');
    return success('finished');
  });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), state => states.push(state));
  t.after(controller.dispose);
  controller.setEditing(true);
  await flush();
  for (const revision of ['first-part', 'second-part', 'finished']) {
    latest = metadata('old', revision);
    controller.changed(true);
    t.mock.timers.tick(1000);
    await flush();
    assert.equal(builds.mock.callCount(), 0, 'a paused agent edit is still an unfinished turn');
    assert.equal(states.some(state => state.status === 'failed'), false);
    assert.deepEqual(shown, []);
  }
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 1);
  assert.deepEqual(shown, ['pdf-finished']);
});

test('a previous compile failure settling during a new agent turn is deferred until its final source', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest = metadata('old', 'first');
  const pending = deferred<EditorBuild>();
  const shown: string[] = [];
  const states: EditorLiveBuildState[] = [];
  mock.method(latexEditor, 'readerLatest', async () => latest);
  let calls = 0;
  mock.method(latexEditor, 'build', async () => {
    if (++calls === 1) return pending.promise;
    latest = metadata('finished');
    return success('finished');
  });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), state => states.push(state));
  t.after(controller.dispose);
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(calls, 1);
  controller.setEditing(true);
  latest = metadata('old', 'finished');
  controller.changed(true);
  pending.resolve({ success: false, log: 'Obsolete source error' });
  await flush();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(calls, 1);
  assert.equal(states.some(state => state.status === 'failed'), false);
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(calls, 2);
  assert.deepEqual(shown, ['pdf-finished']);
});

test('a failed compile for superseded source is discarded before the next saved revision builds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest = metadata('old', 'first');
  const pending = deferred<EditorBuild>();
  const shown: string[] = [];
  const states: EditorLiveBuildState[] = [];
  mock.method(latexEditor, 'readerLatest', async () => latest);
  let calls = 0;
  mock.method(latexEditor, 'build', async () => {
    if (++calls === 1) return pending.promise;
    latest = metadata('finished');
    return success('finished');
  });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), state => states.push(state));
  t.after(controller.dispose);
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  latest = metadata('old', 'finished');
  pending.resolve({ success: false, log: 'Obsolete source error' });
  await flush();
  assert.equal(states.some(state => state.status === 'failed'), false, 'revision checks cover delayed source events');
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(calls, 2);
  assert.deepEqual(shown, ['pdf-finished']);
});

test('saved edits coalesce, including the final write just before the agent finishes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest = metadata('old', 'translated');
  const shown: string[] = [];
  mock.method(latexEditor, 'readerLatest', async () => latest);
  const builds = mock.method(latexEditor, 'build', async () => {
    latest = metadata('translated');
    return success('translated');
  });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.changed(false);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 0);
  controller.setEditing(true);
  controller.changed(true);
  controller.changed(true);
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 1);
  assert.deepEqual(shown, ['pdf-translated']);
});

test('an edit arriving during compilation prevents the stale PDF from replacing the Reader', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest = metadata('old', 'first');
  const first = deferred<EditorBuild>();
  const shown: string[] = [];
  mock.method(latexEditor, 'readerLatest', async () => latest);
  let calls = 0;
  mock.method(latexEditor, 'build', async () => {
    if (++calls === 1) return first.promise;
    latest = metadata('second');
    return success('second');
  });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.setEditing(true);
  controller.changed(true);
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  latest = metadata('first', 'second');
  controller.changed(true);
  first.resolve(success('first'));
  await flush();
  assert.deepEqual(shown, []);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(calls, 2);
  assert.deepEqual(shown, ['pdf-second']);
});

test('closing the local version cancels publication and queued work after a build finishes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = deferred<EditorBuild>();
  const shown: string[] = [];
  mock.method(latexEditor, 'readerLatest', async () => metadata('old', 'new'));
  const builds = mock.method(latexEditor, 'build', () => pending.promise);
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  controller.setEditing(true);
  controller.changed(true);
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  controller.changed(true);
  controller.dispose();
  pending.resolve(success('new'));
  await flush();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 1);
  assert.deepEqual(shown, []);
});

test('failed source keeps the Reader unchanged and builds again only after a new saved revision', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest = metadata('old', 'broken');
  const states: EditorLiveBuildState[] = [];
  const shown: string[] = [];
  mock.method(latexEditor, 'readerLatest', async () => latest);
  const builds = mock.method(latexEditor, 'build', async () => ({ success: false, log: 'A TeX error' }));
  const controller = createEditorLiveBuild(scope, id => shown.push(id), state => states.push(state));
  t.after(controller.dispose);
  controller.setEditing(true);
  controller.changed(true);
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(states.at(-1)?.status, 'failed');
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 1);
  assert.equal(states.at(-1)?.status, 'failed');
  assert.deepEqual(shown, []);
  controller.setEditing(true);
  assert.deepEqual(states.at(-1), { status: 'idle', error: null });
  latest = metadata('old', 'fixed');
  builds.mock.mockImplementation(async () => { latest = metadata('fixed'); return success('fixed'); });
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 1);
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(shown, ['pdf-fixed']);
  assert.deepEqual(states.at(-1), { status: 'idle', error: null });
});

test('a later successful build wins without showing a stale result from this controller', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest = metadata('old', 'first');
  const shown: string[] = [];
  mock.method(latexEditor, 'readerLatest', async () => latest);
  mock.method(latexEditor, 'build', async () => {
    latest = metadata('newer');
    return success('first');
  });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.setEditing(true);
  controller.changed(true);
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(shown, ['pdf-newer']);
});

test('the turn ending checks the final saved source even if its change event has not arrived', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest = metadata('old');
  const shown: string[] = [];
  mock.method(latexEditor, 'readerLatest', async () => latest);
  const builds = mock.method(latexEditor, 'build', async () => {
    latest = metadata('final');
    return success('final');
  });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.setEditing(true);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 0);
  latest = metadata('old', 'final');
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(shown, ['pdf-final']);
});

test('a build completed before the debounce is adopted without compiling again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown: string[] = [];
  mock.method(latexEditor, 'readerLatest', async () => metadata('translated'));
  const builds = mock.method(latexEditor, 'build', async () => success('translated'));
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.setEditing(true);
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(shown, ['pdf-translated']);
  assert.equal(builds.mock.callCount(), 0);
});

test('a question without source changes leaves the original selected', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown: string[] = [];
  mock.method(latexEditor, 'readerLatest', async () => metadata('existing'));
  const builds = mock.method(latexEditor, 'build', async () => success('existing'));
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.setEditing(true);
  t.mock.timers.tick(1000);
  await flush();
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(shown, []);
  assert.equal(builds.mock.callCount(), 0);
});

test('a no-op turn does not build preexisting drafts or an unbuilt project', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const latest of [metadata('old', 'manual-draft'), null]) {
    const shown: string[] = [];
    mock.method(latexEditor, 'readerLatest', async () => latest);
    mock.method(latexEditor, 'sourceState', async () => ({ rootFile: 'main.tex', revision: 'manual-draft' }));
    const builds = mock.method(latexEditor, 'build', async () => success('manual-draft'));
    const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
    controller.setEditing(true);
    controller.reconcile();
    t.mock.timers.tick(1000);
    await flush();
    controller.setEditing(false);
    t.mock.timers.tick(1000);
    await flush();
    assert.equal(builds.mock.callCount(), 0);
    assert.deepEqual(shown, []);
    controller.dispose();
  }
});

test('an actual agent save delivered after turn end still builds the new source', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest = metadata('old');
  mock.method(latexEditor, 'readerLatest', async () => latest);
  const shown: string[] = [];
  const builds = mock.method(latexEditor, 'build', async () => { latest = metadata('new'); return success('new'); });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.setEditing(true);
  await flush();
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  latest = metadata('old', 'new');
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 1);
  assert.deepEqual(shown, ['pdf-new']);
});

test('a confirmed save recovers after the final check could not read the initial source revision', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest = metadata('old', 'new');
  let reads = 0;
  mock.method(latexEditor, 'sourceState', async () => {
    if (++reads === 1) throw new Error('Temporary source read failure');
    return { rootFile: 'main.tex', revision: 'new' };
  });
  mock.method(latexEditor, 'readerLatest', async () => latest);
  mock.method(latexEditor, 'build', async () => { latest = metadata('new'); return success('new'); });
  const shown: string[] = [];
  const states: EditorLiveBuildState[] = [];
  const controller = createEditorLiveBuild(scope, id => shown.push(id), state => states.push(state));
  t.after(controller.dispose);
  controller.setEditing(true);
  await flush();
  assert.equal(states.at(-1)?.status, 'idle');
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(states.at(-1)?.status, 'failed');
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(shown, ['pdf-new']);
  assert.equal(states.at(-1)?.status, 'idle');
});

test('a confirmed source write recovers without reusing a failed turn baseline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  mock.method(latexEditor, 'sourceState', async () => {
    if (++reads === 1) throw new Error('Temporary source read failure');
    return { rootFile: 'main.tex', revision: 'new' };
  });
  mock.method(latexEditor, 'readerLatest', async () => metadata('new'));
  const shown: string[] = [];
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.setEditing(true);
  await flush();
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(shown, ['pdf-new']);
});

test('a completed explicit build without Reader text is shown as PDF only, and a later build with text replaces it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest: EditorReaderBuild = { ...metadata('translated'), textAvailable: false, pdfOnly: true, readerError: 'The local converter was unavailable.' };
  mock.method(latexEditor, 'readerLatest', async () => latest);
  const builds = mock.method(latexEditor, 'build', async () => success('reconverted'));
  const shown: string[] = [];
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.setEditing(true);
  controller.changed(true);
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(shown, ['pdf-translated']);
  latest = metadata('reconverted');
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 0);
  assert.deepEqual(shown, ['pdf-translated', 'pdf-reconverted']);
});

test('opening source for inspection during a turn does not publish an untouched new project', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let exists = false;
  mock.method(latexEditor, 'sourceState', async () => exists ? { rootFile: 'main.tex', revision: 'original-import' } : null);
  mock.method(latexEditor, 'readerLatest', async () => null);
  const builds = mock.method(latexEditor, 'build', async () => success('original-import'));
  const shown: string[] = [];
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.setEditing(true);
  await flush();
  exists = true;
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 0);
  assert.deepEqual(shown, []);
});


test('Reader annotations on a paper with a project share one build and one publication', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest: EditorReaderBuild | null = metadata('original', 'annotated');
  const shown: string[] = [];
  mock.method(latexEditor, 'readerLatest', async () => latest);
  mock.method(latexEditor, 'flushReaderAnnotations', async () => {});
  const opens = mock.method(latexEditor, 'open', async () => null);
  const reconcile = mock.method(latexEditor, 'readerAnnotations', async () => ({ project: null, hasVerifiedSnapshot: true, revision: 'notes', annotations: [] }));
  const builds = mock.method(latexEditor, 'build', async () => { latest = metadata('annotated'); return success('annotated'); });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.annotationsChanged();
  controller.annotationsChanged();
  controller.annotationsChanged();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(opens.mock.callCount(), 0);
  assert.equal(reconcile.mock.callCount(), 1);
  assert.equal(builds.mock.callCount(), 1);
  assert.deepEqual(shown, ['pdf-annotated']);
});

test('a highlight saved on a paper with no project stays in the account: nothing is opened, built or shown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const states: EditorLiveBuildState[] = [];
  const shown: string[] = [];
  mock.method(latexEditor, 'sourceState', async () => null);
  mock.method(latexEditor, 'readerLatest', async () => null);
  mock.method(latexEditor, 'flushReaderAnnotations', async () => {});
  const opens = mock.method(latexEditor, 'open', async () => ({ id: scope.paperKey, source: 'arxiv' as const, rootFile: 'main.tex', files: [] }));
  mock.method(latexEditor, 'readerAnnotations', async () => ({ project: null, hasVerifiedSnapshot: true, revision: 'notes', annotations: [{ id: 'h1', quote: 'q', color: 'yellow' as const, status: 'applied' as const }] }));
  const builds = mock.method(latexEditor, 'build', async () => success('annotated'));
  const controller = createEditorLiveBuild(scope, id => shown.push(id), state => states.push(state));
  t.after(controller.dispose);
  controller.annotationsChanged();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(opens.mock.callCount(), 0, 'the paper’s source is not fetched');
  assert.equal(builds.mock.callCount(), 0);
  assert.deepEqual(shown, []);
  assert.deepEqual(states.at(-1), { status: 'idle', error: null }, 'a saved highlight is not a failure');
});

test('an annotation that cannot be placed keeps the current Reader instead of adopting an older build', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown: string[] = [];
  const states: EditorLiveBuildState[] = [];
  mock.method(latexEditor, 'readerLatest', async () => metadata('existing'));
  mock.method(latexEditor, 'flushReaderAnnotations', async () => {});
  const annotations = mock.method(latexEditor, 'readerAnnotations', async () => ({ project: null, hasVerifiedSnapshot: true, revision: 'new-note', annotations: [{ id: 'h1', quote: 'Repeated words', color: 'yellow' as const, status: 'ambiguous' as const }] }));
  const builds = mock.method(latexEditor, 'build', async () => success('existing'));
  const controller = createEditorLiveBuild(scope, id => shown.push(id), state => states.push(state));
  t.after(controller.dispose);
  controller.annotationsChanged();
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(shown, []);
  assert.equal(builds.mock.callCount(), 0);
  assert.deepEqual(states.at(-1), { status: 'idle', error: null }, 'a highlight waiting for a place is not a failed update');
  controller.annotationsChanged();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(annotations.mock.callCount(), 2, 'a new save checks the pending annotation again');
  assert.deepEqual(shown, []);
});

test('a save that places some highlights and not others builds without the rest; an older Mac app’s refusal is reported', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest = metadata('old', 'annotated');
  let refuse = true;
  const shown: string[] = [];
  const states: EditorLiveBuildState[] = [];
  mock.method(latexEditor, 'readerLatest', async () => latest);
  mock.method(latexEditor, 'flushReaderAnnotations', async () => {});
  const placements = mock.method(latexEditor, 'readerAnnotations', async () => ({ project: null, hasVerifiedSnapshot: true, revision: 'notes', annotations: [
    { id: 'h1', quote: 'Placed words', color: 'yellow' as const, status: 'applied' as const },
    { id: 'h2', quote: 'Repeated words', color: 'yellow' as const, status: 'ambiguous' as const },
  ] }));
  const builds = mock.method(latexEditor, 'build', async () => {
    if (refuse) throw new Error('Reader annotations need placement before building.');
    latest = metadata('annotated');
    return { ...success('annotated'), unplacedAnnotations: 1 };
  });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), state => states.push(state));
  t.after(controller.dispose);
  controller.annotationsChanged();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 1, 'the build is tried');
  assert.deepEqual(states.at(-1), { status: 'failed', error: 'Reader annotations need placement before building.' });
  assert.deepEqual(shown, []);

  // A Mac app that builds without the unplaced highlight.
  refuse = false;
  latest = metadata('old', 'annotated-again');
  controller.annotationsChanged();
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(shown, ['pdf-annotated']);
  assert.deepEqual(states.at(-1), { status: 'idle', error: null, leftOut: { buildId: 'pdf-annotated', highlights: 1 } });

  // Until a build places every highlight, the one on screen is still said to lack them.
  placements.mock.mockImplementation(async () => ({ project: null, hasVerifiedSnapshot: true, revision: 'notes-placed', annotations: [
    { id: 'h1', quote: 'Placed words', color: 'yellow' as const, status: 'applied' as const },
    { id: 'h2', quote: 'Repeated words', color: 'yellow' as const, status: 'applied' as const },
  ] }));
  builds.mock.mockImplementation(async () => { latest = metadata('placed'); return success('placed'); });
  latest = metadata('annotated', 'placed');
  controller.annotationsChanged();
  assert.deepEqual(states.at(-1), { status: 'waiting', error: null, leftOut: { buildId: 'pdf-annotated', highlights: 1 } });
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(shown, ['pdf-annotated', 'pdf-placed']);
  assert.deepEqual(states.at(-1), { status: 'idle', error: null });
});

test('annotation saves during an agent turn wait for its final source before preparing and compiling', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest = metadata('old');
  const shown: string[] = [];
  mock.method(latexEditor, 'readerLatest', async () => latest);
  const flushAnnotations = mock.method(latexEditor, 'flushReaderAnnotations', async () => {});
  mock.method(latexEditor, 'readerAnnotations', async () => ({ project: null, hasVerifiedSnapshot: true, revision: 'notes', annotations: [] }));
  const builds = mock.method(latexEditor, 'build', async () => { latest = metadata('annotated'); return success('annotated'); });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.setEditing(true);
  await flush();
  latest = metadata('old', 'annotated');
  controller.annotationsChanged();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(flushAnnotations.mock.callCount(), 0);
  assert.equal(builds.mock.callCount(), 0);
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(flushAnnotations.mock.callCount(), 1);
  assert.equal(builds.mock.callCount(), 1);
  assert.deepEqual(shown, ['pdf-annotated']);
});

test('a successful PDF with failed native text conversion is shown as PDF only, not as a failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest = metadata('old', 'new');
  const states: EditorLiveBuildState[] = [];
  const shown: string[] = [];
  mock.method(latexEditor, 'readerLatest', async () => latest);
  const builds = mock.method(latexEditor, 'build', async () => {
    latest = { ...metadata('new'), textAvailable: false, pdfOnly: true, readerError: 'The local converter was unavailable.' };
    return success('new');
  });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), state => states.push(state));
  t.after(controller.dispose);
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 1);
  assert.deepEqual(shown, ['pdf-new']);
  assert.deepEqual(states.at(-1), { status: 'idle', error: null });
});

test('a completed build without Reader text that is not PDF only is reported, not shown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const states: EditorLiveBuildState[] = [];
  mock.method(latexEditor, 'readerLatest', async () => oldRecord('translated'));
  const builds = mock.method(latexEditor, 'build', async () => success('translated'));
  const shown: string[] = [];
  const controller = createEditorLiveBuild(scope, id => shown.push(id), state => states.push(state));
  t.after(controller.dispose);
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 0);
  assert.deepEqual(shown, []);
  assert.deepEqual(states.at(-1), { status: 'failed', error: 'Rebuild this source to create native reader text.' });
});

test('a new build that comes back without Reader text and is not PDF only does not replace the readable document', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest = metadata('old', 'new');
  const states: EditorLiveBuildState[] = [];
  const shown: string[] = [];
  mock.method(latexEditor, 'readerLatest', async () => latest);
  const builds = mock.method(latexEditor, 'build', async () => {
    latest = oldRecord('new');
    return success('new');
  });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), state => states.push(state));
  t.after(controller.dispose);
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 1);
  assert.deepEqual(shown, []);
  assert.deepEqual(states.at(-1), { status: 'failed', error: 'Rebuild this source to create native reader text.' });
});

test('a Reader-native latest build does not suppress compiling a LaTeX source change', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest: EditorReaderBuild = {
    buildId: 'native-build',
    builtAt: '2026-12-14T12:00:00Z',
    sourceRevision: 'native-rev',
    currentSourceRevision: 'native-rev',
    stale: false,
    rootFile: 'papertok-reader-text',
    source: 'reader',
    textAvailable: true,
    hasPdf: false,
  };
  const shown: string[] = [];
  mock.method(latexEditor, 'sourceState', async () => ({ rootFile: 'main.tex', revision: 'tex-v2' }));
  mock.method(latexEditor, 'readerLatest', async () => latest);
  const builds = mock.method(latexEditor, 'build', async () => {
    latest = metadata('tex-v2');
    return success('tex-v2');
  });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 1, 'Reader-native latest build must not count as a fresh LaTeX build');
  assert.deepEqual(shown, ['pdf-tex-v2']);
});

test('highlights on native text do not compile unrelated source, and a later source save builds one preview', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown: string[] = [];
  const states: EditorLiveBuildState[] = [];
  mock.method(latexEditor, 'sourceState', async () => ({ rootFile: 'main.tex', revision: 'draft' }));
  mock.method(latexEditor, 'readerLatest', async (_scope: typeof scope, compiled = false) => compiled ? metadata('draft') : native);
  mock.method(latexEditor, 'flushReaderAnnotations', async () => {});
  mock.method(latexEditor, 'readerAnnotations', async () => ({ project: null, hasVerifiedSnapshot: true, revision: 'notes', annotations: [] }));
  const builds = mock.method(latexEditor, 'build', async () => success('draft'));
  const controller = createEditorLiveBuild(scope, id => shown.push(id), state => states.push(state));
  t.after(controller.dispose);
  controller.annotationsChanged();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 0);
  assert.equal(states.at(-1)?.status, 'idle');

  controller.annotationsChanged();
  controller.changed(true);
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(1000);
    await flush();
  }
  assert.equal(builds.mock.callCount(), 1);
  assert.equal(states.at(-1)?.status, 'idle');
  assert.deepEqual(shown, []);
});

test('publishing text during TeX leaves it selected and checks for a later source revision even without an event', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest = metadata('old', 'first');
  let revision = 'first';
  const pending = deferred<EditorBuild>();
  const revisions: string[] = [];
  const shown: string[] = [];
  const states: EditorLiveBuildState[] = [];
  mock.method(latexEditor, 'sourceState', async () => ({ rootFile: 'main.tex', revision }));
  mock.method(latexEditor, 'readerLatest', async () => latest);
  mock.method(latexEditor, 'build', async () => {
    revisions.push(revision);
    return revision === 'first' ? pending.promise : success(revision);
  });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), state => states.push(state));
  t.after(controller.dispose);
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  latest = native;
  revision = 'second';
  pending.resolve(success('first'));
  await flush();
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(1000);
    await flush();
  }
  assert.deepEqual(revisions, ['first', 'second']);
  assert.deepEqual(shown, []);
  assert.equal(states.at(-1)?.status, 'idle');
});

test('a new agent turn invalidates a successful build still waiting for its Reader metadata', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = deferred<EditorReaderBuild>();
  let latest: EditorReaderBuild | Promise<EditorReaderBuild> = metadata('old', 'first');
  let revision = 'first';
  const shown: string[] = [];
  mock.method(latexEditor, 'sourceState', async () => ({ rootFile: 'main.tex', revision }));
  mock.method(latexEditor, 'readerLatest', async () => latest);
  const builds = mock.method(latexEditor, 'build', async () => {
    if (revision === 'first') latest = pending.promise;
    return success(revision);
  });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 1);
  controller.setEditing(true);
  controller.changed(true);
  latest = native;
  revision = 'final';
  pending.resolve({ ...metadata('first'), textAvailable: false, pdfOnly: true });
  await flush();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 1);
  assert.deepEqual(shown, []);
  controller.setEditing(false);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 2);
  assert.deepEqual(shown, []);
});

test('a queued TeX preview that already includes a later save does not rebuild that revision', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let revision = 'first';
  const pending = deferred<EditorBuild>();
  const shown: string[] = [];
  mock.method(latexEditor, 'sourceState', async () => ({ rootFile: 'main.tex', revision }));
  mock.method(latexEditor, 'readerLatest', async () => native);
  const builds = mock.method(latexEditor, 'build', () => pending.promise);
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  revision = 'final';
  controller.changed(true);
  pending.resolve(success('final'));
  await flush();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 1);
  assert.deepEqual(shown, []);
});

test('Undo removing the last version before a successful build answers does not recreate it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let latest: EditorReaderBuild | null = native;
  const shown: string[] = [];
  mock.method(latexEditor, 'sourceState', async () => ({ rootFile: 'main.tex', revision: 'same' }));
  mock.method(latexEditor, 'readerLatest', async () => latest);
  const builds = mock.method(latexEditor, 'build', async () => {
    latest = null;
    return success('same');
  });
  const controller = createEditorLiveBuild(scope, id => shown.push(id), () => {});
  t.after(controller.dispose);
  controller.changed(true);
  t.mock.timers.tick(1000);
  await flush();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(builds.mock.callCount(), 1);
  assert.deepEqual(shown, []);
});
