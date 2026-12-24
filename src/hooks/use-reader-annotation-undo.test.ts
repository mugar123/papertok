import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { Timestamp } from 'firebase/firestore';
import { loadReaderAnnotationUndo } from '../../tests/dom/component-modules.ts';
import type { SavedReaderAnnotations, UserHighlight } from '../services/user-highlight-service.ts';
import type { EditorReaderPublicationEvent } from '../models/latex-editor.ts';

const scope = { uid: 'reader', paperKey: 'paper-key' };
const row = (note: string, stamp: number): UserHighlight => ({ id: 'h1', paperId: 'paper', paperTitle: 'A paper', kind: 'user', level: 'full-text', language: 'en', sectionId: 'b1', paragraphIndex: 0, quote: 'Selected words.', note, createdAt: new Timestamp(stamp, 0) });
const saved = (...annotations: UserHighlight[]): SavedReaderAnnotations => ({ uid: scope.uid, paperId: 'paper', status: 'ready', annotations });
const publication = (revision: string, kind: 'annotations' | 'source' | 'mixed' = 'annotations'): EditorReaderPublicationEvent => ({ publication: { changeId: `change-${revision}`, kind, canUndo: false }, buildId: `build-${revision}`, sourceRevision: `source-${revision}`, annotationsRevision: revision, undone: false });
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function reader(t: TestContext, initial = saved(row('Before.', 10))) {
  const hook = await loadReaderAnnotationUndo();
  t.after(async () => { cleanup(); await hook.close(); });
  const { annotationUndo } = hook;
  const restored = t.mock.method(annotationUndo, 'restore');
  const rebuild = t.mock.fn<Parameters<typeof hook.useReaderAnnotationUndo>[0]['rebuild']>(async () => {});
  let props: Parameters<typeof hook.useReaderAnnotationUndo>[0] = { scope, savedSnapshot: initial, publication: null, rebuild };
  let observed: ReturnType<typeof hook.useReaderAnnotationUndo>;
  function Reader() { observed = hook.useReaderAnnotationUndo(props); return null; }
  const view = render(createElement(Reader));
  return {
    state: () => observed,
    restore: restored, rebuild,
    show: async (patch: Partial<typeof props>) => { await act(async () => { props = { ...props, ...patch }; view.rerender(createElement(Reader)); await flush(); }); },
    register: async (revision: string, snapshot: SavedReaderAnnotations) => { await act(async () => { observed.registerSnapshot(revision, snapshot); await flush(); }); },
    observe: async (event: EditorReaderPublicationEvent) => { await act(async () => { observed.observePublication(event); await flush(); }); },
    startUndo: async (withPointer = false) => {
      let done: Promise<boolean> = Promise.resolve(false);
      await act(async () => { done = observed.undo(withPointer); await flush(); });
      return { done };
    },
  };
}

test('one publication coalesces confirmed changes and undo waits for fresh confirmation and Reader commit', async t => {
  const h = await reader(t);
  const first = saved(row('First edit.', 20));
  const final = saved(row('Final edit.', 21));
  await h.show({ savedSnapshot: first });
  await h.register('first', first);
  await h.show({ savedSnapshot: final });
  await h.register('final', final);
  await h.show({ publication: publication('final') });
  assert.equal(h.state().canUndo, true);
  assert.equal(h.state().annotationId, 'h1');
  assert.deepEqual(h.state().annotation, row('Final edit.', 21));
  const built = deferred<void>();
  h.rebuild.mock.mockImplementation(() => built.promise);
  const undo = await h.startUndo();
  assert.equal(h.state().status, 'confirming');
  assert.equal(h.state().canonicalRestored, true);
  assert.deepEqual(h.restore.mock.calls[0].arguments[0].changes, [{ id: 'h1', before: row('Before.', 10), after: row('Final edit.', 21) }]);
  await h.show({ savedSnapshot: saved(row('Before.', 10)) });
  assert.equal(h.rebuild.mock.callCount(), 0, 'old rows are not confirmation of the new canonical write');
  await h.show({ savedSnapshot: saved(row('Before.', 30)) });
  assert.equal(h.state().status, 'rebuilding');
  assert.equal(h.state().busy, true);
  assert.equal(h.rebuild.mock.calls[0].arguments[0].snapshot.annotations[0].createdAt instanceof Timestamp, true);
  await act(async () => { built.resolve(); assert.equal(await undo.done, true); });
  assert.equal(h.state().status, 'undone');
  assert.equal(h.state().canUndo, false);
  assert.equal(h.restore.mock.callCount(), 1);
});

test('late publication binds its own revision rather than the newest synchronized rows', async t => {
  const h = await reader(t);
  const first = saved(row('First edit.', 20));
  const second = saved(row('Later edit.', 21));
  await h.show({ savedSnapshot: first });
  await h.register('first', first);
  await h.show({ savedSnapshot: second });
  await h.register('second', second);
  await h.show({ publication: publication('first') });
  h.restore.mock.mockImplementation(async () => 'changed');
  const undo = await h.startUndo();
  assert.equal(await undo.done, false);
  assert.equal(h.restore.mock.calls[0].arguments[0].changes[0].after?.note, 'First edit.');
  assert.equal(h.state().canUndo, false);
  assert.match(h.state().error ?? '', /newer edits were kept/);
  assert.equal(h.rebuild.mock.callCount(), 0);
});

test('missing history and mixed changes never authorize canonical-only undo', async t => {
  const h = await reader(t);
  await h.show({ publication: publication('missing') });
  assert.equal(h.state().canUndo, false);
  const next = saved(row('Edited.', 20));
  await h.show({ savedSnapshot: next });
  await h.register('mixed', next);
  await h.show({ publication: publication('mixed', 'mixed') });
  assert.equal(h.state().canUndo, false);
  assert.match(h.state().reason ?? '', /cannot be undone together/);
  assert.equal(await h.state().undo(), false);
  assert.equal(h.restore.mock.callCount(), 0);
});

test('a watcher acknowledgement before CAS returns is used, and a rebuild retry never repeats CAS', async t => {
  const h = await reader(t);
  const changed = saved(row('Edited.', 20));
  await h.show({ savedSnapshot: changed });
  await h.register('edit', changed);
  await h.show({ publication: publication('edit') });
  const canonical = deferred<'restored'>();
  h.restore.mock.mockImplementation(() => canonical.promise);
  h.rebuild.mock.mockImplementationOnce(async () => { throw new Error('The restored source did not compile.'); });
  const first = await h.startUndo();
  const duplicate = await h.startUndo();
  assert.equal(h.restore.mock.callCount(), 1);
  await h.show({ savedSnapshot: saved(row('Before.', 30)) });
  await act(async () => { canonical.resolve('restored'); assert.equal(await first.done, false); assert.equal(await duplicate.done, false); });
  assert.equal(h.state().status, 'failed');
  assert.equal(h.state().canonicalRestored, true);
  assert.match(h.state().error ?? '', /did not compile/);
  const retry = await h.startUndo();
  assert.equal(await retry.done, true);
  assert.equal(h.restore.mock.callCount(), 1);
  assert.equal(h.rebuild.mock.callCount(), 2);
});

test('confirmation timeout can retry from the committed canonical stage', async t => {
  const h = await reader(t, saved());
  const added = saved(row('Added.', 20));
  await h.show({ savedSnapshot: added });
  await h.register('create', added);
  await h.show({ publication: publication('create') });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = await h.startUndo();
  await act(async () => { t.mock.timers.tick(10_000); assert.equal(await first.done, false); });
  assert.equal(h.state().status, 'failed');
  const second = await h.startUndo();
  await h.show({ savedSnapshot: saved() });
  assert.equal(await second.done, true);
  assert.equal(h.restore.mock.callCount(), 1);
  assert.equal(h.rebuild.mock.callCount(), 1);
});

test('a deleted note is restored from fresh rows and its undo publication becomes the next baseline', async t => {
  const h = await reader(t);
  const removed = saved();
  await h.show({ savedSnapshot: removed });
  await h.register('deleted', removed);
  await h.show({ publication: publication('deleted') });
  const built = deferred<void>();
  h.rebuild.mock.mockImplementation(() => built.promise);
  const undo = await h.startUndo();
  const restored = saved(row('Before.', 30));
  await h.show({ savedSnapshot: restored });
  await h.register('restored', restored);
  await h.show({ publication: publication('restored') });
  assert.equal(h.state().status, 'rebuilding', 'the rebuild event does not replace the operation in progress');
  await act(async () => { built.resolve(); assert.equal(await undo.done, true); });
  const edited = saved(row('A new edit after undo.', 40));
  await h.show({ savedSnapshot: edited });
  await h.register('next', edited);
  await h.show({ publication: publication('next') });
  h.restore.mock.mockImplementation(async () => 'changed');
  const next = await h.startUndo();
  assert.equal(await next.done, false);
  assert.deepEqual(h.restore.mock.calls[1].arguments[0].changes[0].before, row('Before.', 30));
});

test('only the confirmed restoration revision identifies an undo rebuild, including after a failed build', async t => {
  const h = await reader(t);
  const edited = saved(row('Edited.', 20));
  await h.show({ savedSnapshot: edited });
  await h.register('edited', edited);
  await h.show({ publication: publication('edited') });
  assert.equal(h.state().restorationRevision, undefined);
  const build = deferred<void>();
  h.rebuild.mock.mockImplementationOnce(() => build.promise);
  const undo = await h.startUndo();
  const restored = saved(row('Before.', 30));
  await h.show({ savedSnapshot: restored });
  assert.equal(h.state().restorationRevision, undefined, 'canonical acknowledgement alone does not identify a build');
  await h.register('restored-full-row-revision', restored);
  assert.equal(h.state().restorationRevision, 'restored-full-row-revision');
  await act(async () => { build.reject(new Error('The restored source did not compile.')); assert.equal(await undo.done, false); });
  assert.equal(h.state().restorationRevision, 'restored-full-row-revision');
  assert.equal(h.state().canUndo, true);
  const rewritten = saved(row('Before.', 31));
  await h.show({ savedSnapshot: rewritten });
  await h.register('same-text-later-write', rewritten);
  assert.equal(h.state().restorationRevision, 'restored-full-row-revision', 'a later save of identical prose is not this restoration');
  const retry = await h.startUndo();
  assert.equal(await retry.done, true);
  assert.equal(h.state().restorationRevision, 'restored-full-row-revision');
  assert.equal(h.restore.mock.callCount(), 1);
  const later = saved(row('A different later note.', 40));
  await h.show({ savedSnapshot: later });
  await h.register('later', later);
  await h.show({ publication: publication('later') });
  assert.equal(h.state().restorationRevision, undefined, 'a newer binding cannot inherit the earlier restoration identity');
});

test('evicted revision correlations do not borrow newer rows to authorize an old publication', async t => {
  const h = await reader(t);
  for (let index = 0; index < 9; index++) {
    const snapshot = saved(row(`Edit ${index}.`, 20 + index));
    await h.show({ savedSnapshot: snapshot });
    await h.register(`revision-${index}`, snapshot);
  }
  await h.show({ publication: publication('revision-0') });
  assert.equal(h.state().canUndo, false);
  assert.match(h.state().reason ?? '', /not available in this session/);
  assert.equal(h.restore.mock.callCount(), 0);
});

test('account or paper changes discard late undo callbacks', async t => {
  const h = await reader(t);
  const changed = saved(row('Edited.', 20));
  await h.show({ savedSnapshot: changed });
  await h.register('edit', changed);
  await h.show({ publication: publication('edit') });
  const canonical = deferred<'restored'>();
  h.restore.mock.mockImplementation(() => canonical.promise);
  const undo = await h.startUndo();
  await h.show({ scope: { uid: 'other', paperKey: 'other-paper' }, savedSnapshot: null, publication: null });
  await act(async () => { canonical.resolve('restored'); assert.equal(await undo.done, false); });
  assert.equal(h.state().changeId, null);
  assert.equal(h.state().busy, false);
  assert.equal(h.rebuild.mock.callCount(), 0);
});

test('an affected annotation changed during rebuild aborts the caller and never claims the Reader was restored', async t => {
  const h = await reader(t);
  const changed = saved(row('Edited.', 20));
  await h.show({ savedSnapshot: changed });
  await h.register('edit', changed);
  await h.show({ publication: publication('edit') });
  const build = deferred<void>();
  h.rebuild.mock.mockImplementation(() => build.promise);
  const undo = await h.startUndo();
  await h.show({ savedSnapshot: saved(row('Before.', 30)) });
  const signal = h.rebuild.mock.calls[0].arguments[0].signal;
  await h.show({ savedSnapshot: saved(row('Another device edited this note.', 31)) });
  assert.equal(signal.aborted, true);
  await act(async () => { build.resolve(); assert.equal(await undo.done, false); });
  assert.equal(h.state().status, 'failed');
  assert.equal(h.state().canUndo, false);
});

test('a later unrelated note aborts the full restored snapshot while retaining the committed canonical stage', async t => {
  const h = await reader(t);
  const changed = saved(row('Edited.', 20));
  await h.show({ savedSnapshot: changed });
  await h.register('edit', changed);
  await h.show({ publication: publication('edit') });
  const build = deferred<void>();
  h.rebuild.mock.mockImplementation(() => build.promise);
  const undo = await h.startUndo();
  await h.show({ savedSnapshot: saved(row('Before.', 30)) });
  const signal = h.rebuild.mock.calls[0].arguments[0].signal;
  await h.show({ savedSnapshot: saved(row('Before.', 30), { ...row('Another note.', 31), id: 'other' }) });
  assert.equal(signal.aborted, true);
  await act(async () => { build.resolve(); assert.equal(await undo.done, false); });
  assert.equal(h.state().canonicalRestored, true);
  assert.equal(h.state().canUndo, false);
  assert.equal(await h.state().undo(), false);
  assert.equal(h.restore.mock.callCount(), 1);
});

for (const kind of ['source', 'mixed', 'annotations', 'annotations-legacy', 'undo-original'] as const) {
  test(`a newer ${kind} publication aborts an annotation rebuild without claiming success`, async t => {
    const h = await reader(t);
    const changed = saved(row('Edited.', 20));
    await h.show({ savedSnapshot: changed });
    await h.register('edit', changed);
    await h.show({ publication: publication('edit') });
    const build = deferred<void>();
    h.rebuild.mock.mockImplementation(() => build.promise);
    const undo = await h.startUndo();
    await h.show({ savedSnapshot: saved(row('Before.', 30)) });
    const next = kind === 'undo-original' ? { ...publication('newer', 'source'), buildId: null, undone: true }
      : kind === 'annotations-legacy' ? { ...publication('newer'), annotationsRevision: undefined } : publication('newer', kind);
    await h.show({ publication: next });
    assert.equal(h.rebuild.mock.calls[0].arguments[0].signal.aborted, true);
    await act(async () => { build.resolve(); assert.equal(await undo.done, false); });
    assert.match(h.state().error ?? '', /newer Reader version/);
    assert.equal(h.state().canonicalRestored, true);
    assert.equal(h.state().canUndo, false);
  });
}

test('superseding a pending CAS records its eventual canonical commit and never starts the old rebuild', async t => {
  const h = await reader(t);
  const changed = saved(row('Edited.', 20));
  await h.show({ savedSnapshot: changed });
  await h.register('edit', changed);
  await h.show({ publication: publication('edit') });
  const canonical = deferred<'restored'>();
  h.restore.mock.mockImplementation(() => canonical.promise);
  const undo = await h.startUndo();
  await h.show({ publication: publication('new-source', 'source') });
  await act(async () => { canonical.resolve('restored'); assert.equal(await undo.done, false); });
  assert.equal(h.state().canonicalRestored, true);
  assert.equal(h.state().status, 'failed');
  assert.equal(h.rebuild.mock.callCount(), 0);
  assert.equal(await h.state().undo(), false);
  assert.equal(h.restore.mock.callCount(), 1);
});

test('raw Undo-to-Original aborts before the displayed document changes and never binds an unparsed publication', async t => {
  const h = await reader(t);
  const changed = saved(row('Edited.', 20));
  await h.show({ savedSnapshot: changed });
  await h.register('edit', changed);
  await h.show({ publication: publication('edit') });
  const build = deferred<void>();
  h.rebuild.mock.mockImplementation(() => build.promise);
  const undo = await h.startUndo();
  const restored = saved(row('Before.', 30));
  await h.show({ savedSnapshot: restored });
  await h.register('restored', restored);
  await h.observe(publication('restored'));
  assert.equal(h.rebuild.mock.calls[0].arguments[0].signal.aborted, false, 'the known restoration publication may finish');
  assert.equal(h.state().changeId, 'change-edit', 'raw events cannot bind an unparsed build');
  await h.observe({ ...publication('original', 'source'), buildId: null, undone: true });
  assert.equal(h.rebuild.mock.calls[0].arguments[0].signal.aborted, true);
  await act(async () => { build.resolve(); assert.equal(await undo.done, false); });
  assert.equal(h.state().changeId, 'change-edit');
  assert.equal(h.state().canonicalRestored, true);
});

test('a conflicting correlation cannot replace an older build’s full canonical rows', async t => {
  const h = await reader(t);
  const original = saved(row('Edited.', 20));
  await h.show({ savedSnapshot: original });
  await h.register('shared', original);
  const rewritten = saved(row('Edited.', 30));
  await h.show({ savedSnapshot: rewritten });
  await h.register('shared', rewritten);
  await h.show({ publication: publication('shared') });
  assert.equal(h.state().canUndo, false);
  assert.equal(await h.state().undo(), false);
  assert.equal(h.restore.mock.callCount(), 0);
});

for (const previousBuildId of [undefined, null, 'prior-build']) {
  test(`rebuild preserves previous selection ${String(previousBuildId)} and activation across retry`, async t => {
    const h = await reader(t);
    const changed = saved(row('Edited.', 20));
    await h.show({ savedSnapshot: changed });
    await h.register('edit', changed);
    const event = publication('edit');
    event.publication.previousBuildId = previousBuildId;
    await h.show({ publication: event });
    h.rebuild.mock.mockImplementationOnce(async () => { throw new Error('Try the build again.'); });
    const first = await h.startUndo(true);
    await h.show({ savedSnapshot: saved(row('Before.', 30)) });
    assert.equal(await first.done, false);
    assert.equal(h.rebuild.mock.calls[0].arguments[0].previousBuildId, previousBuildId);
    assert.equal(h.rebuild.mock.calls[0].arguments[0].withPointer, true);
    const retry = await h.startUndo();
    assert.equal(await retry.done, true);
    assert.equal(h.rebuild.mock.calls[1].arguments[0].previousBuildId, previousBuildId);
    assert.equal(h.rebuild.mock.calls[1].arguments[0].withPointer, false);
    assert.equal(h.restore.mock.callCount(), 1);
  });
}
