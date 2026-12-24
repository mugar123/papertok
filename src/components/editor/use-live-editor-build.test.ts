import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, useLayoutEffect } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { loadLiveEditorBuild } from '../../../tests/dom/component-modules.ts';
import type { EditorBuild, EditorReaderBuild, EditorScope } from '../../models/latex-editor.ts';

const scope = { uid: 'reader', paperKey: 'paper-a' };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() {
  let resolve: (value: T) => void = () => { throw new Error('Uninitialized promise'); };
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
type ReaderProps = { scope: EditorScope | null; visible: boolean; editing: boolean };
async function reader(t: TestContext, initial: Partial<ReaderProps> = {}) {
  const loaded = await loadLiveEditorBuild();
  t.after(async () => { cleanup(); await loaded.close(); });
  const projects = new Map<string, { revision: string; buildId: string; builtRevision: string }>();
  const key = (owner: EditorScope) => JSON.stringify([owner.uid, owner.paperKey]);
  const project = (owner: EditorScope) => {
    let value = projects.get(key(owner));
    if (!value) {
      value = { revision: 's0', buildId: 'original', builtRevision: 's0' };
      projects.set(key(owner), value);
    }
    return value;
  };
  const subscriptions: { scope: EditorScope; changed: (sourceWrite?: boolean) => void; active: boolean; acknowledged: boolean; ready: ReturnType<typeof deferred<() => void>> }[] = [];
  t.mock.method(loaded.latexEditor, 'onChanged', (owner: EditorScope, changed: (sourceWrite?: boolean) => void) => {
    const subscription = { scope: owner, changed, active: false, acknowledged: false, ready: deferred<() => void>() };
    subscriptions.push(subscription);
    return subscription.ready.promise;
  });
  const publications = new Map<string, NonNullable<EditorReaderBuild['publication']>>();
  t.mock.method(loaded.latexEditor, 'readerLatest', async (owner: EditorScope): Promise<EditorReaderBuild> => {
    const current = project(owner);
    return {
      buildId: current.buildId, builtAt: '2026-12-02T10:00:00Z', sourceRevision: current.builtRevision,
      currentSourceRevision: current.revision, stale: current.builtRevision !== current.revision, rootFile: 'main.tex', source: 'import',
      textAvailable: true, publication: publications.get(current.buildId),
    };
  });
  const source = t.mock.method(loaded.latexEditor, 'sourceState', async (owner: EditorScope) => ({ rootFile: 'main.tex', revision: project(owner).revision }));
  const notes = { project: null, hasVerifiedSnapshot: true, revision: 'notes', annotations: [] };
  const annotations = t.mock.method(loaded.latexEditor, 'flushReaderAnnotations', async (owner: EditorScope) => {
    if (notes.hasVerifiedSnapshot) project(owner).revision += ':annotated';
  });
  t.mock.method(loaded.latexEditor, 'readerAnnotations', async () => ({ ...notes }));
  const pendingBuilds: { scope: EditorScope; revision: string; result: ReturnType<typeof deferred<EditorBuild>> }[] = [];
  const builds = t.mock.method(loaded.latexEditor, 'build', (owner: EditorScope) => {
    const pending = { scope: owner, revision: project(owner).revision, result: deferred<EditorBuild>() };
    pendingBuilds.push(pending);
    return pending.result.promise;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown: string[] = [];
  const causes: string[] = [];
  let state: ReturnType<typeof loaded.useLiveEditorBuild> | null = null;
  function Reader({ scope: owner, visible, editing, onCommit }: ReaderProps & { onCommit?: () => void }) {
    state = loaded.useLiveEditorBuild(owner, { visible, editing, onBuilt: (id, cause) => { shown.push(id); causes.push(cause); } });
    useLayoutEffect(() => { onCommit?.(); }, [onCommit]);
    return null;
  }
  let props: ReaderProps = { scope, visible: true, editing: true, ...initial };
  const view = render(createElement(Reader, props));
  const event = (owner: EditorScope, sourceWrite: boolean) => {
    for (const subscription of subscriptions) {
      if (subscription.active && key(subscription.scope) === key(owner)) subscription.changed(sourceWrite);
    }
  };
  return {
    show: (update: Partial<ReaderProps>, onCommit?: () => void) => {
      props = { ...props, ...update };
      view.rerender(createElement(Reader, { ...props, onCommit }));
    },
    write: (revision = 's1', owner = scope, notify = true) => {
      project(owner).revision = revision;
      if (notify) act(() => event(owner, true));
    },
    notifySave: () => act(() => event(scope, true)),
    publish: (buildId: string, owner = scope) => {
      Object.assign(project(owner), { buildId, builtRevision: project(owner).revision });
      act(() => event(owner, false));
    },
    tick: async () => { await act(async () => { t.mock.timers.tick(1000); await flush(); }); },
    complete: async (index = 0, buildId = 'translated', success = true) => { await act(async () => {
      const pending = pendingBuilds[index];
      if (success) Object.assign(project(pending.scope), { buildId, builtRevision: pending.revision });
      pending.result.resolve({ success, log: '', buildId: success ? buildId : undefined, sourceRevision: pending.revision });
      await flush();
    }); },
    acknowledge: async () => { await act(async () => {
      for (const subscription of subscriptions) {
        if (subscription.acknowledged) continue;
        subscription.acknowledged = true;
        subscription.active = true;
        subscription.ready.resolve(() => { subscription.active = false; });
      }
      await flush();
    }); },
    unmount: view.unmount,
    state: () => state!, builds, shown, annotations, notes, causes, source, publications,
  };
}

async function readerAfterUnverifiedNote(t: TestContext) {
  const app = await reader(t, { editing: false });
  await app.acknowledge();
  app.notes.hasVerifiedSnapshot = false;
  act(() => app.state().annotationsChanged());
  await app.tick();
  assert.equal(app.state().status, 'failed');
  assert.equal(app.builds.mock.callCount(), 0);
  app.notes.hasVerifiedSnapshot = true;
  return app;
}

test('retrying a note after a question with editing enabled keeps Original selected', async t => {
  const app = await readerAfterUnverifiedNote(t);
  app.show({ editing: true });
  app.show({ editing: false });
  await app.tick();
  assert.equal(app.annotations.mock.callCount(), 2);
  await app.complete();
  assert.deepEqual(app.causes, ['annotations']);
});

test('a source save during the next turn takes priority over a retried note', async t => {
  const app = await readerAfterUnverifiedNote(t);
  app.show({ editing: true });
  app.write('new text');
  app.show({ editing: false });
  await app.tick();
  assert.equal(app.annotations.mock.callCount(), 2);
  await app.complete();
  assert.deepEqual(app.causes, ['source']);
});

test('a late source notification cannot turn a text edit into a note-only retry', async t => {
  const app = await readerAfterUnverifiedNote(t);
  app.show({ editing: true });
  app.write('new text', scope, false);
  app.show({ editing: false });
  await app.tick();
  assert.equal(app.annotations.mock.callCount(), 2);
  await app.complete();
  assert.deepEqual(app.causes, ['source']);
});

for (const timing of ['during', 'after']) {
  test(`a note receipt ${timing} the turn leaves Original selected when LaTeX already includes the note`, async t => {
    const app = await reader(t);
    await app.acknowledge();
    app.write('s0 with a placed highlight', scope, false);
    if (timing === 'after') app.show({ editing: false });
    act(() => app.state().annotationsChanged());
    if (timing === 'during') app.show({ editing: false });
    await app.tick();
    // The Mac only records a publication once a new build is selected.
    await app.complete(0, 'placed');
    assert.deepEqual(app.causes, ['annotations']);
  });
}

for (const kind of ['mixed', 'annotations'] as const) {
  test(`a late note receipt respects an existing ${kind} publication without rebuilding it`, async t => {
    const app = await reader(t);
    app.write('already applied', scope, false);
    app.show({ editing: false });
    act(() => app.state().annotationsChanged());
    app.annotations.mock.mockImplementationOnce(async () => {});
    app.publications.set('published', { changeId: 'applied', kind, canUndo: false });
    app.publish('published');
    await app.tick();
    assert.equal(app.builds.mock.callCount(), 0);
    assert.deepEqual(app.shown, ['published']);
    assert.deepEqual(app.causes, [kind === 'mixed' ? 'source' : 'annotations']);
  });
}

async function readerCheckingBuild(t: TestContext) {
  const app = await reader(t);
  await app.acknowledge();
  act(() => app.state().annotationsChanged());
  app.write('late edit', scope, false);
  const final = deferred<{ rootFile: string; revision: string }>();
  app.source.mock.mockImplementationOnce(() => final.promise);
  app.show({ editing: false });
  await app.tick();
  await app.complete();
  assert.deepEqual(app.shown, []);
  const finish = async () => {
    await act(async () => {
      final.resolve({ rootFile: 'main.tex', revision: 'late edit' });
      await flush();
    });
  };
  return { app, finish };
}

test('a slow revision check cannot replace a different account’s document', async t => {
  const { app, finish } = await readerCheckingBuild(t);
  app.show({ scope: { ...scope, uid: 'other-reader' } });
  await app.acknowledge();
  await finish();
  assert.deepEqual(app.shown, []);
});

test('a mixed build verified while hidden reaches Reader exactly once on return', async t => {
  const { app, finish } = await readerCheckingBuild(t);
  app.show({ visible: false });
  await finish();
  assert.deepEqual(app.shown, []);
  app.show({ visible: true });
  await app.tick();
  app.show({ visible: false });
  app.show({ visible: true });
  await app.tick();
  assert.deepEqual(app.shown, ['translated']);
  assert.deepEqual(app.causes, ['source']);
  assert.equal(app.builds.mock.callCount(), 1);
});

test('a verified build replaced while hidden cannot open on return', async t => {
  const { app, finish } = await readerCheckingBuild(t);
  app.show({ visible: false });
  await finish();
  app.write('a newer revision');
  app.show({ visible: true });
  await app.tick();
  assert.deepEqual(app.shown, []);
  await app.complete(1, 'newest');
  assert.deepEqual(app.shown, ['newest']);
});

test('the next unchanged turn does not cancel a prior build being verified', async t => {
  const { app, finish } = await readerCheckingBuild(t);
  app.show({ editing: true });
  await finish();
  app.show({ editing: false });
  await app.tick();
  assert.deepEqual(app.shown, ['translated']);
  assert.deepEqual(app.causes, ['source']);
  assert.equal(app.builds.mock.callCount(), 1);
});

test('delivery of the matching save during verification shows the mixed build once', async t => {
  const app = await reader(t);
  await app.acknowledge();
  // Both edits are in the same snapshot. Only the late save event identifies the source edit.
  app.write('new source', scope, false);
  act(() => app.state().annotationsChanged());
  const final = deferred<{ rootFile: string; revision: string }>();
  app.source.mock.mockImplementationOnce(() => final.promise);
  app.show({ editing: false });
  await app.tick();
  await app.complete();
  assert.deepEqual(app.shown, []);
  app.notifySave();
  await act(async () => { final.resolve({ rootFile: 'main.tex', revision: 'new source' }); await flush(); });
  await app.tick();
  assert.deepEqual(app.shown, ['translated']);
  assert.deepEqual(app.causes, ['source']);
  assert.equal(app.builds.mock.callCount(), 1);
});

test('a failed note cannot mask a source revision detected in another account', async t => {
  const app = await readerAfterUnverifiedNote(t);
  const replacement = { ...scope, uid: 'other-reader' };
  app.show({ scope: replacement, editing: true });
  await app.acknowledge();
  app.write('new text', replacement, false);
  app.show({ editing: false });
  await app.tick();
  assert.equal(app.annotations.mock.callCount(), 1);
  await app.complete();
  assert.deepEqual(app.causes, ['source']);
});

test('a failed source build does not turn a later note into a source save', async t => {
  const app = await reader(t, { editing: false });
  await app.acknowledge();
  app.write('broken source');
  await app.tick();
  await app.complete(0, 'failed', false);
  assert.equal(app.state().status, 'failed');
  act(() => app.state().annotationsChanged());
  await app.tick();
  await app.complete(1, 'note');
  assert.deepEqual(app.causes, ['annotations']);
});

test('an annotation-only PDF is reported separately so Original can stay selected', async t => {
  const app = await reader(t, { editing: false });
  await app.acknowledge();
  act(() => app.state().annotationsChanged());
  await app.tick();
  await app.complete();
  assert.deepEqual(app.causes, ['annotations']);
  app.write('new text');
  await app.tick();
  await app.complete(1, 'revised');
  assert.deepEqual(app.causes, ['annotations', 'source']);
});

test('a queued source edit still reaches My version when a note is saved in the same batch', async t => {
  const app = await reader(t, { editing: false });
  await app.acknowledge();
  app.write('source-edit');
  act(() => app.state().annotationsChanged());
  await app.tick();
  await app.complete();
  assert.deepEqual(app.causes, ['source']);
});

test('hiding Reader pauses an annotation build at commit and resumes it on return', async t => {
  const app = await reader(t, { editing: false });
  await app.acknowledge();
  act(() => app.state().annotationsChanged());
  app.show({ visible: false }, () => { t.mock.timers.tick(1000); });
  assert.equal(app.annotations.mock.callCount(), 0, 'a due build must not flush annotations in the hidden Reader');
  app.show({ visible: true });
  await app.tick();
  assert.equal(app.annotations.mock.callCount(), 1);
  await app.complete();
  assert.deepEqual(app.shown, ['translated']);
});

test('starting an editing turn captures source before its first committed save', async t => {
  const app = await reader(t, { editing: false });
  await app.acknowledge();
  app.show({ editing: true }, () => app.write('first-save', scope, false));
  app.show({ editing: false });
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 1, 'an early save is still a change from the turn’s baseline');
  await app.complete();
  assert.deepEqual(app.shown, ['translated']);
});

test('an annotation saved as the paper switches belongs to its new Reader', async t => {
  const app = await reader(t, { editing: false });
  await app.acknowledge();
  const replacement = { ...scope, paperKey: 'replacement' };
  app.show({ scope: replacement }, () => app.state().annotationsChanged());
  await app.tick();
  assert.deepEqual(app.annotations.mock.calls.map(call => call.arguments[0]), [replacement]);
  await app.complete();
  assert.deepEqual(app.shown, ['translated']);
});

test('returning during the same agent turn preserves its deferred source build', async t => {
  const app = await reader(t);
  await app.acknowledge();
  app.write();
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 0, 'intermediate source must wait for the turn to end');
  app.show({ visible: false });
  await app.tick();
  app.show({ visible: true });
  await app.acknowledge();
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 0);
  app.show({ editing: false });
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 1, 'returning must not replace the turn baseline with its saved source');
  await app.complete();
  assert.deepEqual(app.shown, ['translated']);
});

test('a turn ending while hidden builds its final source once on return', async t => {
  const app = await reader(t);
  await app.acknowledge();
  app.write();
  await app.tick();
  app.show({ visible: false });
  app.write('final');
  app.show({ editing: false });
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 0);
  assert.deepEqual(app.shown, []);
  app.show({ visible: true });
  await app.acknowledge();
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 1);
  await app.complete();
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 1);
  assert.deepEqual(app.shown, ['translated']);
});

test('a turn ending before listener acknowledgement still builds its final source after a visibility pause', async t => {
  const app = await reader(t);
  app.write('final', scope, false);
  app.show({ visible: false, editing: false });
  await app.acknowledge();
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 0);
  app.show({ visible: true });
  await app.acknowledge();
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 1);
  await app.complete();
  assert.deepEqual(app.shown, ['translated']);
  assert.equal(app.state().status, 'idle');
});

test('a note cannot hide an edit saved before listener acknowledgement while the reader is hidden', async t => {
  const app = await reader(t);
  act(() => app.state().annotationsChanged());
  app.write('final', scope, false);
  app.show({ visible: false, editing: false });
  await app.acknowledge();
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 0);
  app.show({ visible: true });
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 1);
  await app.complete();
  assert.deepEqual(app.causes, ['source']);
});

test('a turn that starts while hidden retains its source baseline until Reader returns', async t => {
  const app = await reader(t, { visible: false, editing: false });
  await app.acknowledge();
  app.show({ editing: true });
  app.write('final', scope, false);
  app.show({ editing: false });
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 0);
  app.show({ visible: true });
  await app.acknowledge();
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 1);
  await app.complete();
  assert.deepEqual(app.shown, ['translated']);
});

test('a completed build stays hidden and is rechecked against current source on return', async t => {
  const app = await reader(t);
  await app.acknowledge();
  app.write();
  app.show({ editing: false });
  await app.tick();
  assert.equal(app.state().status, 'building');
  app.show({ visible: false });
  await app.complete(0, 'superseded');
  assert.deepEqual(app.shown, []);
  assert.equal(app.state().status, 'idle');
  app.write('newer');
  app.show({ visible: true });
  await app.acknowledge();
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 2);
  assert.deepEqual(app.shown, []);
  await app.complete(1, 'newest');
  assert.deepEqual(app.shown, ['newest']);
});

test('returning after a hidden compilation adopts it once when its source is still current', async t => {
  const app = await reader(t);
  await app.acknowledge();
  app.write();
  app.show({ editing: false });
  await app.tick();
  app.show({ visible: false });
  await app.complete();
  assert.deepEqual(app.shown, []);
  app.show({ visible: true });
  await app.acknowledge();
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 1);
  assert.deepEqual(app.shown, ['translated']);
  assert.equal(app.state().status, 'idle');
  app.show({ visible: false });
  app.show({ visible: true });
  await app.acknowledge();
  await app.tick();
  assert.deepEqual(app.shown, ['translated']);
});

test('an explicitly completed current agent build waits for visibility but not the end of the turn', async t => {
  const app = await reader(t);
  await app.acknowledge();
  app.write();
  app.show({ visible: false });
  app.publish('agent-built');
  await app.tick();
  assert.deepEqual(app.shown, []);
  app.show({ visible: true });
  await app.acknowledge();
  await app.tick();
  assert.deepEqual(app.shown, ['agent-built']);
  assert.equal(app.builds.mock.callCount(), 0);
});

for (const replacement of [{ uid: 'other-reader', paperKey: scope.paperKey }, { uid: scope.uid, paperKey: 'paper-b' }]) {
  test(`switching to ${JSON.stringify(replacement)} discards deferred edits and late completions`, async t => {
    const app = await reader(t);
    await app.acknowledge();
    app.write();
    app.show({ editing: false });
    await app.tick();
    app.show({ visible: false });
    app.write('later');
    app.show({ scope: replacement, visible: true });
    await app.acknowledge();
    await app.complete(0, 'wrong-owner');
    await app.tick();
    assert.deepEqual(app.shown, []);
    assert.equal(app.builds.mock.callCount(), 1);
    app.show({ editing: true });
    app.write('replacement', replacement);
    app.show({ editing: false });
    await app.tick();
    assert.equal(app.builds.mock.callCount(), 2);
    assert.deepEqual(app.builds.mock.calls[1].arguments[0], replacement);
    await app.complete(1, 'right-owner');
    assert.deepEqual(app.shown, ['right-owner']);
  });
}

test('late listener registration for the previous account cannot enqueue a build', async t => {
  const app = await reader(t);
  app.write('unobserved', scope, false);
  app.show({ scope: { uid: 'other-reader', paperKey: scope.paperKey }, editing: false });
  await app.acknowledge();
  app.write('late-event');
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 0);
  assert.deepEqual(app.shown, []);
});

test('visibility changes during an unchanged turn do not adopt an existing manual draft', async t => {
  const app = await reader(t, { editing: false });
  await app.acknowledge();
  app.write('manual-draft', scope, false);
  app.publish('manual-built');
  app.show({ editing: true });
  app.show({ visible: false });
  app.show({ editing: false });
  app.show({ visible: true });
  await app.acknowledge();
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 0);
  assert.deepEqual(app.shown, []);
});

test('unmounting discards a pending build without a late document replacement', async t => {
  const app = await reader(t);
  await app.acknowledge();
  app.write();
  app.show({ editing: false });
  await app.tick();
  app.unmount();
  await app.complete();
  assert.deepEqual(app.shown, []);
});

test('another unchanged turn while hidden does not discard an earlier unobserved saved revision', async t => {
  const app = await reader(t);
  app.show({ visible: false });
  app.write('first-turn', scope, false);
  app.show({ editing: false });
  await app.acknowledge();
  app.show({ editing: true });
  app.show({ editing: false });
  app.show({ visible: true });
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 1);
  await app.complete();
  assert.deepEqual(app.shown, ['translated']);
});

test('saved annotations survive a visibility pause and wait for the editing turn to end', async t => {
  const app = await reader(t);
  await app.acknowledge();
  act(() => app.state().annotationsChanged());
  app.show({ visible: false });
  app.show({ editing: false });
  await app.tick();
  assert.equal(app.annotations.mock.callCount(), 0);
  assert.equal(app.builds.mock.callCount(), 0);
  app.show({ visible: true });
  await app.acknowledge();
  await app.tick();
  assert.equal(app.annotations.mock.callCount(), 1);
  assert.equal(app.builds.mock.callCount(), 1);
  await app.complete(0, 'notes-built');
  assert.deepEqual(app.shown, ['notes-built']);
  assert.deepEqual(app.causes, ['annotations']);
});

test('pausing for annotation undo does not adopt its manual build without queued agent edits', async t => {
  const app = await reader(t, { editing: false });
  await app.acknowledge();
  app.show({ visible: false });
  app.write('restored-notes', scope, false);
  app.publish('undo-built');
  app.show({ visible: true });
  await app.acknowledge();
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 0);
  assert.deepEqual(app.shown, []);
});

test('a failed build finishing while hidden is not recompiled on each return', async t => {
  const app = await reader(t);
  await app.acknowledge();
  app.write();
  app.show({ editing: false });
  await app.tick();
  app.show({ visible: false });
  await app.complete(0, 'failed', false);
  for (let visit = 0; visit < 2; visit += 1) {
    app.show({ visible: true });
    await app.acknowledge();
    await app.tick();
    assert.equal(app.builds.mock.callCount(), 1);
    assert.deepEqual(app.shown, []);
    app.show({ visible: false });
  }
  app.write('corrected');
  app.show({ visible: true });
  await app.acknowledge();
  await app.tick();
  assert.equal(app.builds.mock.callCount(), 2);
  await app.complete(1, 'corrected-build');
  assert.deepEqual(app.shown, ['corrected-build']);
});
