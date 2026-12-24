import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { act, cleanup, renderHook } from '@testing-library/react';
import { loadReaderChangeMessages } from '../../../tests/dom/component-modules.ts';
import type { ReaderChangeHandlers, ReaderChangeReport } from '../../services/agent-session.ts';
import type { EditorReaderBuild, EditorReaderDocument, EditorReaderPublicationEvent, EditorReaderUndo, EditorScope } from '../../models/latex-editor.ts';
import type { FullText } from '../../utils/full-text.ts';

type Props = Parameters<typeof import('./use-reader-change-messages.ts').useReaderChangeMessages>[0];
const scope = { uid: 'reader', paperKey: 'paper' };
const doc = (id: string, ...text: string[]): FullText => ({ source: 'editor', sourceUrl: `papertok-editor://${id}`, body: text.map(text => ({ t: 'p', children: [{ t: 'text', text }] })), abstract: [], notes: [], references: [], conversionErrors: 0 });
const publication = (id = '1', kind: 'source' | 'annotations' | 'mixed' = 'source'): EditorReaderPublicationEvent => ({ publication: { changeId: `change-${id}`, kind, canUndo: kind === 'source' }, buildId: `build-${id}`, sourceRevision: `revision-${id}`, undone: false });
const nativeUndo = (): EditorReaderUndo => ({ publication: { changeId: 'change-1', kind: 'source', canUndo: false }, selected: null, latest: null, project: { id: 'project', rootFile: 'main.tex', source: 'import', files: [] } });
const metadata = (id: string): EditorReaderBuild => ({ buildId: `build-${id}`, builtAt: '2026-12-03T10:00:00Z', sourceRevision: `revision-${id}`, currentSourceRevision: `revision-${id}`, stale: false, rootFile: 'main.tex', source: 'import', textAvailable: true, publication: publication(id).publication });
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function setup(t: TestContext, patch: Partial<Props> = {}) {
  const parser = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
  t.after(() => {
    if (parser) Object.defineProperty(globalThis, 'DOMParser', parser);
    else Reflect.deleteProperty(globalThis, 'DOMParser');
  });
  const { useReaderChangeMessages, latexEditor, close } = await loadReaderChangeMessages();
  t.after(async () => { cleanup(); await close(); });
  const reports: ReaderChangeReport[] = [];
  const selections: Array<[string, string | null]> = [];
  const updates: { id: string; value: { canUndo: boolean; reason?: string; undone?: boolean } }[] = [];
  let attached: ReaderChangeHandlers | null = null;
  let notify: (event: EditorReaderPublicationEvent) => void = () => { throw new Error('No subscription'); };
  const listening = t.mock.method(latexEditor, 'onReaderPublicationChanged', async (_scope: EditorScope, callback: (event: EditorReaderPublicationEvent) => void) => { notify = callback; return () => {}; });
  const prior = t.mock.method(latexEditor, 'readerDocument', async (): Promise<EditorReaderDocument | null> => null);
  const native = t.mock.method(latexEditor, 'undoReaderChange', async () => nativeUndo());
  const latest = t.mock.method(latexEditor, 'readerLatest', async (): Promise<EditorReaderBuild | null> => null);
  const selected = t.mock.method(latexEditor, 'readerSelected', async (): Promise<EditorReaderBuild | null> => null);
  const locations: unknown[][] = [];
  let props: Props = {
    scope, publication: publication(), original: doc('original', 'Same', 'Original'), doc: doc('build-1', 'Same', 'Translated'), pdfOnlyBuild: null,
    annotations: { changeId: null, canUndo: false, undo: async () => false },
    session: {
      editingPaperKey: null, agent: null,
      reportReaderSelection: (paperKey, buildId) => { selections.push([paperKey, buildId]); },
      reportReaderChange: report => { reports.push(report); },
      updateReaderChange: (id, value) => { updates.push({ id, value }); },
      attachReaderChanges: handlers => { attached = handlers; return () => { if (attached === handlers) attached = null; }; },
    },
    navigation: () => 0,
    reveal: async (location, build, pointer) => { locations.push([location, build, pointer]); }, restore: async () => {}, ...patch,
  };
  const hook = renderHook((input: Props) => useReaderChangeMessages(input), { initialProps: props });
  await act(async () => {});
  return {
    reports, selections, updates, locations, native, prior, selected, latest, listening, hook,
    handlers: () => { assert.ok(attached); return attached; },
    notify: async (event: EditorReaderPublicationEvent) => { await act(async () => notify(event)); },
    change: (next: Partial<Props>) => { props = { ...props, ...next }; act(() => hook.rerender(props)); },
  };
}

test('a publication is reported only after its own document is committed, with a destination compared to Original', async t => {
  const state = await setup(t, { doc: doc('older-build', 'Same', 'Old version') });
  assert.equal(state.reports.length, 0);
  assert.equal(state.handlers().displays('build-1'), false);
  state.change({ doc: doc('build-1', 'Same', 'Translated') });
  assert.equal(state.handlers().displays('build-1'), true);
  assert.equal(state.reports.length, 1);
  assert.equal(state.reports[0].buildId, 'build-1');
  assert.equal(await state.handlers().reveal('change-1', false), null);
  assert.deepEqual(state.locations, [[{ passage: 'e:build-1:b1' }, 'build-1', false]]);
});

test('a PDF-only version is confirmed when its PDF is shown', async t => {
  const state = await setup(t, { doc: null });
  assert.equal(state.reports.length, 0, 'nothing is confirmed before its PDF is on screen');
  state.change({ pdfOnlyBuild: 'build-1' });
  assert.deepEqual(state.reports.map(({ changeId, buildId, pdfOnly, canUndo }) => ({ changeId, buildId, pdfOnly, canUndo })), [
    { changeId: 'change-1', buildId: 'build-1', pdfOnly: true, canUndo: true },
  ]);
  // There is no passage to go to: nothing is opened or scrolled.
  assert.equal(await state.handlers().reveal('change-1', true), 'This change has no text passage to jump to.');
  assert.deepEqual(state.locations, []);
  assert.equal(state.prior.mock.callCount(), 0);
  // The PDF of another build confirms nothing.
  await state.notify(publication('2'));
  state.change({ publication: publication('2'), pdfOnlyBuild: 'build-1' });
  assert.equal(state.reports.length, 1);
});

test('a text change after a PDF-only version goes to its passage, compared with the last text the reader saw', async t => {
  const state = await setup(t, { doc: null, pdfOnlyBuild: 'build-1' });
  assert.equal(state.reports.length, 1);
  // The next change has text again (its preamble was fixed), built on the PDF-only one.
  const next = publication('2');
  const second = { ...next, publication: { ...next.publication, previousBuildId: 'build-1' } };
  await state.notify(second);
  state.change({ publication: second, pdfOnlyBuild: null, doc: doc('build-2', 'Same', 'Translated') });
  assert.equal(state.reports.length, 2);
  assert.equal(await state.handlers().reveal('change-2', true), null);
  assert.deepEqual(state.locations, [[{ passage: 'e:build-2:b1' }, 'build-2', true]]);
  assert.equal(state.prior.mock.callCount(), 0, 'the PDF-only build has no document to read');
});

test('Undo works from a PDF-only version', async t => {
  const restored: unknown[] = [];
  const state = await setup(t, { doc: null, pdfOnlyBuild: 'build-1', restore: async (result, withPointer) => { restored.push([result, withPointer]); } });
  assert.equal(state.reports.length, 1);
  assert.deepEqual(await state.handlers().undo('change-1', true), { undone: true });
  assert.equal(state.native.mock.callCount(), 1);
  assert.deepEqual(state.native.mock.calls[0].arguments, [scope, 'change-1', 'revision-1']);
  assert.deepEqual(restored, [[nativeUndo(), true]]);
});

test('a publication built on earlier source edits says so in its report, and one that was not does not', async t => {
  const first = publication();
  const state = await setup(t, { publication: { ...first, publication: { ...first.publication, includesEarlierEdits: true } } });
  assert.equal(state.reports.length, 1);
  assert.equal(state.reports[0].includesEarlierEdits, true);
  await state.notify(publication('2'));
  state.change({ publication: publication('2'), doc: doc('build-2', 'Same', 'Translated again') });
  assert.equal(state.reports.length, 2);
  assert.equal(state.reports[1].changeId, 'change-2');
  assert.equal(state.reports[1].includesEarlierEdits, undefined);
});

test('an attached Reader replays its committed change when the chat opens, but not a pending document or an old account', async t => {
  const state = await setup(t, { publication: publication('1', 'annotations'), annotations: { changeId: 'change-1', canUndo: true, undo: async () => true } });
  state.reports.length = 0;
  act(() => state.handlers().report());
  assert.deepEqual(state.reports.map(({ changeId, kind, canUndo }) => ({ changeId, kind, canUndo })), [
    { changeId: 'change-1', kind: 'notes', canUndo: true },
  ]);
  state.change({ publication: publication('2', 'annotations') });
  state.reports.length = 0;
  act(() => state.handlers().report());
  assert.deepEqual(state.reports, [], 'the next build is not confirmed until its document commits');
  const former = state.handlers();
  state.change({ scope: { uid: 'another-account', paperKey: 'paper' }, publication: null, doc: null });
  act(() => former.report());
  assert.deepEqual(state.reports, [], 'a detached account cannot report through the new Reader');
});

test('annotation Undo reports the latest failure and availability after its asynchronous operation', async t => {
  const waiting = deferred<boolean>();
  const undo = () => waiting.promise;
  const state = await setup(t, { publication: publication('1', 'annotations'), annotations: { changeId: 'change-1', canUndo: true, undo } });
  const result = state.handlers().undo('change-1', true);
  state.change({ annotations: { changeId: 'change-1', canUndo: false, reason: 'A later save replaced these notes.', error: 'Their newer changes were kept.', undo } });
  await act(async () => waiting.resolve(false));
  assert.deepEqual(await result, { undone: false, canUndo: false, reason: 'A later save replaced these notes.', message: 'Their newer changes were kept.' });
  assert.equal(state.native.mock.callCount(), 0);
});


test('a native Undo that resolves after leaving and returning to the same account cannot restore that new Reader', async t => {
  let restored = 0;
  const state = await setup(t, { restore: async () => { restored++; } });
  const waiting = deferred<EditorReaderUndo>();
  state.native.mock.mockImplementation(() => waiting.promise);
  const answer = state.handlers().undo('change-1', true);
  state.change({ scope: { uid: 'other', paperKey: 'paper' }, publication: null });
  state.change({ scope, publication: publication() });
  await act(async () => waiting.resolve(nativeUndo()));
  assert.deepEqual(await answer, { undone: false, canUndo: false, message: 'The open paper or account changed.' });
  assert.equal(restored, 0);
});

test('source Undo waits for the restored document and cancels its success if that Reader goes away', async t => {
  const waiting = deferred<void>();
  let restoring = 0;
  const state = await setup(t, { restore: async () => { restoring++; await waiting.promise; } });
  let settled = false;
  const answer = state.handlers().undo('change-1', false).then(result => { settled = true; return result; });
  await act(async () => {});
  assert.equal(restoring, 1);
  assert.equal(settled, false);
  state.change({ scope: null, publication: null });
  await act(async () => waiting.resolve());
  assert.equal((await answer).undone, false);
});

test('retry after native Undo committed restores the cached result without repeating source mutation', async t => {
  let attempts = 0;
  const state = await setup(t, { restore: async result => { assert.equal(result.selected, null); if (++attempts === 1) throw new Error('Reader read failed'); } });
  assert.deepEqual(await state.handlers().undo('change-1', true), { undone: false, canUndo: true, message: 'Reader read failed' });
  assert.deepEqual(await state.handlers().undo('change-1', false), { undone: true });
  assert.equal(attempts, 2);
  assert.equal(state.native.mock.callCount(), 1);
});

test('annotation Undo rebuild does not announce a new update and keeps its precise annotation destination', async t => {
  const waiting = deferred<boolean>();
  const undo = () => waiting.promise;
  const annotation = { sectionId: 'old-reader:b2', quote: 'Selected words', occurrence: 1 };
  const state = await setup(t, { publication: publication('1', 'annotations'), annotations: { changeId: 'change-1', canUndo: true, status: 'idle', annotation, undo } });
  assert.equal(await state.handlers().reveal('change-1', true), null);
  assert.deepEqual(state.locations, [[{ passage: 'old-reader:b2', quote: 'Selected words', occurrence: 1 }, 'build-1', true]]);
  const answer = state.handlers().undo('change-1', true);
  const restored = { ...publication('undo-rebuild', 'annotations'), annotationsRevision: 'exact-restoration-snapshot' };
  await state.notify(restored);
  state.change({ publication: restored, doc: doc('build-undo-rebuild', 'Same', 'Original'), annotations: { changeId: 'change-1', canUndo: false, status: 'rebuilding', canonicalRestored: true, restorationRevision: 'exact-restoration-snapshot', annotation, undo } });
  await act(async () => waiting.resolve(true));
  assert.deepEqual(await answer, { undone: true });
  assert.equal(state.reports.length, 1);
  assert.equal(state.native.mock.callCount(), 0);
});

test('a persisted change without an available baseline does not invent a first-paragraph destination', async t => {
  const state = await setup(t, { original: null });
  assert.equal(state.reports.length, 1);
  assert.equal(await state.handlers().reveal('change-1', true), 'The previous Reader text is unavailable for comparison. Try again after it loads.');
  assert.deepEqual(state.locations, []);
});

test('Go to change waits for navigation and preserves explicit failures', async t => {
  const waiting = deferred<void>();
  const state = await setup(t, { reveal: async () => waiting.promise });
  let settled = false;
  const answer = state.handlers().reveal('change-1', true).then(result => { settled = true; return result; });
  await act(async () => {});
  assert.equal(settled, false);
  await act(async () => waiting.reject(new Error('The selected passage was removed')));
  assert.equal(await answer, 'The selected passage was removed');
});

test('an external Undo read failure is explicit and retry repeats only the Reader restore', async t => {
  let attempts = 0;
  const state = await setup(t, { restore: async () => { if (++attempts === 1) throw new Error('Previous text unavailable'); } });
  await state.notify({ ...publication(), undone: true, buildId: null, selected: null, latest: null });
  assert.equal(state.hook.result.current.error, 'Previous text unavailable');
  assert.equal(state.reports.at(-1)?.error, 'Previous text unavailable');
  assert.equal(state.updates.some(update => update.value.undone), false);
  await act(async () => state.hook.result.current.retry?.());
  assert.equal(attempts, 2);
  assert.equal(state.native.mock.callCount(), 0);
  assert.equal(state.hook.result.current.error, null);
  assert.deepEqual(state.updates.at(-1), { id: 'change-1', value: { canUndo: false, undone: true } });
});

test('a later committed change invalidates an older failed restore instead of undoing the newer Reader', async t => {
  let attempts = 0;
  const state = await setup(t, { restore: async () => { attempts++; throw new Error('Previous text unavailable'); } });
  await state.notify({ ...publication(), undone: true, buildId: null, selected: null, latest: null });
  state.change({ publication: publication('2'), doc: doc('build-2', 'Same', 'Another translation') });
  await state.notify(publication('2'));
  assert.equal(state.hook.result.current.error, null);
  const answer = await state.handlers().undo('change-1', false);
  assert.equal(answer.undone, false);
  assert.equal(attempts, 1);
  assert.equal(state.native.mock.callCount(), 0);
});

test('an incomplete Undo event cannot falsely select Original', async t => {
  const restored: string[] = [];
  const state = await setup(t, { restore: async result => { restored.push(result.selected?.buildId ?? 'Original'); } });
  await state.notify({ ...publication(), undone: true });
  assert.deepEqual(restored, []);
  assert.match(state.hook.result.current.error ?? '', /previous Reader version was not supplied/);
  state.selected.mock.mockImplementation(async () => metadata('0'));
  state.latest.mock.mockImplementation(async () => metadata('1'));
  await act(async () => state.hook.result.current.retry());
  assert.deepEqual(restored, ['build-0']);
  assert.equal(state.hook.result.current.error, null);
  assert.equal(state.native.mock.callCount(), 0);
});

test('a repeated Reader connection failure leaves retry available until dismissed', async t => {
  const state = await setup(t);
  const reconnect = deferred<() => void>();
  state.listening.mock.mockImplementationOnce(async () => { throw new Error('Reader connection failed'); });
  await act(async () => state.change({ scope: { ...scope } }));
  state.listening.mock.mockImplementationOnce(() => reconnect.promise);
  await act(async () => state.hook.result.current.retry?.());
  assert.equal(state.hook.result.current.retrying, true);
  await act(async () => reconnect.reject(new Error('Reader connection failed')));
  assert.equal(state.hook.result.current.retrying, false);
  assert.equal(state.hook.result.current.error, 'Reader connection failed');
  act(() => state.hook.result.current.dismissError());
  assert.equal(state.hook.result.current.error, null);
  assert.equal(state.native.mock.callCount(), 0);
});

test('a failed live subscription is visible and retries without modifying source', async t => {
  const state = await setup(t);
  state.listening.mock.mockImplementationOnce(async () => { throw new Error('Reader event connection failed'); });
  await act(async () => state.change({ scope: { ...scope } }));
  assert.equal(state.hook.result.current.error, 'Reader event connection failed');
  assert.equal(state.reports.at(-1)?.error, 'Reader event connection failed');
  await act(async () => state.hook.result.current.retry?.());
  assert.equal(state.hook.result.current.error, null);
  assert.equal(state.listening.mock.callCount(), 3);
  assert.equal(state.native.mock.callCount(), 0);
});

test('publication observation cancels annotation work even before documents are ready and during source Undo', async t => {
  const observed: EditorReaderPublicationEvent[] = [];
  const waiting = deferred<EditorReaderUndo>();
  const state = await setup(t, {
    annotations: { changeId: null, canUndo: false, undo: async () => false, observePublication: event => { observed.push(event); } },
  });
  state.native.mock.mockImplementation(() => waiting.promise);
  const answer = state.handlers().undo('change-1', false);
  const undone = { ...publication(), undone: true, selected: null, latest: null };
  await state.notify(undone);
  assert.deepEqual(observed, [undone], 'busy source Undo must still notify the annotation cancellation owner');
  await act(async () => waiting.resolve(nativeUndo()));
  assert.equal((await answer).undone, true);
  const pending = publication('2', 'annotations');
  await state.notify(pending);
  assert.deepEqual(observed, [undone, pending]);
  assert.equal(state.reports.length, 1, 'a native event alone cannot announce a document that is not displayed');
});

test('a subscription rejection without an error payload remains a failure', async t => {
  const state = await setup(t);
  state.listening.mock.mockImplementationOnce(() => Promise.reject());
  await act(async () => state.change({ scope: { ...scope } }));
  assert.equal(state.hook.result.current.error, 'Reader changes could not be followed. Try again.');
  await act(async () => state.hook.result.current.retry?.());
  assert.equal(state.hook.result.current.error, null);
});

test('a native selection reaches the chat before the new document is shown', async t => {
  const state = await setup(t);
  await state.notify(publication('2'));
  assert.deepEqual(state.selections, [['paper', 'build-2']]);
  assert.deepEqual(state.reports.map(report => report.buildId), ['build-1']);
});

test('a newer native publication cancels an older source Undo before the newer document parses', async t => {
  const waiting = deferred<EditorReaderUndo>();
  let restored = 0;
  const state = await setup(t, { restore: async () => { restored++; } });
  state.native.mock.mockImplementation(() => waiting.promise);
  const answer = state.handlers().undo('change-1', false);
  await state.notify(publication('2'));
  await act(async () => waiting.resolve(nativeUndo()));
  assert.equal((await answer).undone, false);
  assert.equal(restored, 0, 'a newer native publication must not be overwritten while its document is loading');
  assert.equal(state.reports.length, 1, 'the newer change is still not announced before its document is committed');
  const retry = await state.handlers().undo('change-1', false);
  assert.equal(retry.undone ? undefined : retry.canUndo, false);
});

test('a newer native publication invalidates cached Undo recovery before the newer document parses', async t => {
  let restores = 0;
  const state = await setup(t, { restore: async () => { restores++; throw new Error('Reader read failed'); } });
  await state.handlers().undo('change-1', false);
  await state.notify(publication('2'));
  state.change({ annotations: { changeId: null, canUndo: false, reason: 'Snapshot changed', undo: async () => false } });
  const answer = await state.handlers().undo('change-1', false);
  assert.equal(answer.undone, false);
  assert.equal(answer.undone ? undefined : answer.canUndo, false);
  assert.equal(restores, 1);
  assert.equal(state.native.mock.callCount(), 1);
});

test('Go to an annotation retains its native passage token when the displayed quote was translated', async t => {
  const state = await setup(t, {
    publication: publication('1', 'annotations'), doc: doc('build-1', 'Palabras seleccionadas en español'),
    annotations: { changeId: 'change-1', canUndo: false, undo: async () => false,
      annotation: { sectionId: 'original:section1', quote: 'Selected words in English', sourcePassage: 'annotation-token' } },
  });
  assert.equal(await state.handlers().reveal('change-1', true), null);
  assert.deepEqual(state.locations, [[{
    passage: 'original:section1', quote: 'Selected words in English', occurrence: undefined, sourcePassage: 'annotation-token',
  }, 'build-1', true]]);
});

test('the first late document cannot report an older publication after a newer native publication', async t => {
  const state = await setup(t, { doc: null });
  await state.notify(publication('2'));
  state.change({ doc: doc('build-1', 'Same', 'Old translation') });
  assert.equal(state.reports.length, 0);
  assert.equal((await state.handlers().undo('change-1', false)).undone, false);
  assert.equal(state.native.mock.callCount(), 0);
  state.change({ publication: publication('2'), doc: doc('build-2', 'Same', 'New translation') });
  assert.equal(state.reports.length, 1);
  assert.equal(state.reports[0].changeId, 'change-2');
});

test('a newer confirmed document waits for its delayed native publication before reporting', async t => {
  const state = await setup(t);
  await state.notify(publication('2'));
  state.change({ publication: publication('3'), doc: doc('build-3', 'Same', 'Latest translation') });
  assert.equal(state.reports.length, 1);
  await state.notify(publication('3'));
  assert.equal(state.reports.length, 2);
  assert.equal(state.reports[1].changeId, 'change-3');
});

test('a missed event is reconciled once against selected metadata without requiring the latest build', async t => {
  const state = await setup(t, { doc: null });
  await state.notify(publication('2'));
  const waiting = deferred<EditorReaderBuild | null>();
  state.selected.mock.mockImplementation(() => waiting.promise);
  state.change({ publication: publication('3'), doc: doc('build-3', 'Latest selected translation') });
  state.change({ publication: publication('3'), doc: doc('build-3', 'Latest selected translation') });
  assert.equal(state.selected.mock.callCount(), 1);
  assert.equal(state.reports.length, 0);
  await act(async () => waiting.resolve(metadata('3')));
  assert.equal(state.reports.length, 1);
  assert.equal(state.reports[0].changeId, 'change-3');
});

test('a settled selection mismatch is not reread for every render', async t => {
  const state = await setup(t, { doc: null });
  await state.notify(publication('2'));
  await act(async () => state.change({ doc: doc('build-1', 'Older translation') }));
  assert.equal(state.selected.mock.callCount(), 1);
  await act(async () => state.change({ publication: publication(), doc: doc('build-1', 'Older translation') }));
  assert.equal(state.selected.mock.callCount(), 1);
  assert.equal(state.reports.length, 0);
});

test('a selection verification cannot revive a change after another native publication', async t => {
  const state = await setup(t, { doc: null });
  await state.notify(publication('2'));
  const waiting = deferred<EditorReaderBuild | null>();
  state.selected.mock.mockImplementation(() => waiting.promise);
  state.change({ publication: publication('3'), doc: doc('build-3', 'Older translation') });
  await state.notify(publication('4'));
  await act(async () => waiting.resolve(metadata('3')));
  assert.equal(state.reports.length, 0);
  state.change({ publication: publication('4'), doc: doc('build-4', 'Newer translation') });
  assert.equal(state.reports[0].changeId, 'change-4');
});

test('selection verification failure is explicit and reconnect retries it without changing source', async t => {
  const state = await setup(t, { doc: null });
  await state.notify(publication('2'));
  state.selected.mock.mockImplementationOnce(async () => { throw new Error('Selected metadata could not be read'); });
  state.selected.mock.mockImplementation(async () => metadata('3'));
  await act(async () => state.change({ publication: publication('3'), doc: doc('build-3', 'Selected translation') }));
  assert.equal(state.hook.result.current.error, 'Selected metadata could not be read');
  assert.equal(state.reports.length, 0);
  await act(async () => state.hook.result.current.retry?.());
  assert.equal(state.hook.result.current.error, null);
  assert.equal(state.reports[0].changeId, 'change-3');
  assert.equal(state.native.mock.callCount(), 0);
});

test('reopening a saved version reports its confirmed document without waiting for a replayed event', async t => {
  const state = await setup(t);
  assert.equal(state.reports[0].changeId, 'change-1');
  assert.equal(state.selected.mock.callCount(), 0);
});

test('a newer annotation edit is reported even while a superseded Undo remains failed', async t => {
  const state = await setup(t, {
    publication: publication('1', 'annotations'),
    annotations: { changeId: 'change-1', canUndo: false, status: 'failed', canonicalRestored: true,
      restorationRevision: 'older-restoration', undo: async () => false },
  });
  const newer = { ...publication('2', 'annotations'), annotationsRevision: 'new-independent-save' };
  await state.notify(newer);
  state.change({ publication: newer, doc: doc('build-2', 'Another annotated passage') });
  assert.equal(state.reports.length, 2);
  assert.equal(state.reports[1].changeId, 'change-2');
});

test('a cold imported My version without a publication receipt supplies the baseline for its next addition', async t => {
  const state = await setup(t, { original: null, publication: null, doc: null });
  // Retained native builds created before publication receipts still have a committed Reader document.
  state.change({ doc: doc('saved-import', 'Previously translated opening.', 'Existing explanation.') });
  assert.equal(state.reports.length, 0);
  await state.notify(publication());
  const added = doc('build-1', 'Previously translated opening.', 'New explanation of the equation.', 'Existing explanation.');
  state.change({ doc: added });
  state.change({ publication: publication(), doc: added });
  assert.equal(state.reports.length, 1);
  assert.equal(await state.handlers().reveal('change-1', true), null);
  assert.deepEqual(state.locations, [[{ passage: 'e:build-1:b1' }, 'build-1', true]]);
});

test('a late legacy document cannot seed a baseline after a newer publication was observed', async t => {
  const state = await setup(t, { original: null, publication: null, doc: null });
  await state.notify(publication());
  state.change({ doc: doc('late-older-build', 'An obsolete paragraph.') });
  state.change({ publication: publication(), doc: doc('build-1', 'Current paragraph.', 'An added explanation.') });
  assert.equal(state.reports.length, 1);
  assert.equal(await state.handlers().reveal('change-1', true), 'The previous Reader text is unavailable for comparison. Try again after it loads.');
  assert.equal(state.locations.length, 0);
});

test('a saved legacy document is not a baseline for another account or paper', async t => {
  const state = await setup(t, { original: null, publication: null, doc: doc('saved-import', 'An earlier account’s paragraph.') });
  state.change({ scope: { uid: 'another-reader', paperKey: 'another-paper' }, doc: null });
  state.change({ publication: publication(), doc: doc('build-1', 'This account’s first saved document.') });
  assert.equal(await state.handlers().reveal('change-1', false), 'The previous Reader text is unavailable for comparison. Try again after it loads.');
  assert.equal(state.locations.length, 0);
});

test('a restored legacy My version becomes the baseline for an addition after Undo', async t => {
  const state = await setup(t, { original: null, publication: null, doc: doc('saved-import', 'English opening.', 'Existing explanation.') });
  await state.notify(publication());
  state.change({ publication: publication(), doc: doc('build-1', 'A translated opening.', 'Existing explanation.') });
  const restored = { ...metadata('saved-import'), buildId: 'saved-import', publication: undefined };
  await state.notify({ ...publication(), undone: true, selected: restored, latest: restored });
  state.change({ publication: null, doc: doc('saved-import', 'English opening.', 'Existing explanation.') });
  await state.notify(publication('2'));
  state.change({ publication: publication('2'), doc: doc('build-2', 'English opening.', 'An added explanation after Undo.', 'Existing explanation.') });
  assert.equal(await state.handlers().reveal('change-2', true), null);
  assert.deepEqual(state.locations, [[{ passage: 'e:build-2:b1' }, 'build-2', true]]);
});

test('a cached legacy document committed before the Undo receipt still becomes the next baseline', async t => {
  const state = await setup(t, { original: null, publication: null, doc: doc('saved-import', 'English opening.', 'Existing explanation.') });
  await state.notify(publication());
  state.change({ publication: publication(), doc: doc('build-1', 'A translated opening.', 'Existing explanation.') });
  state.change({ publication: null, doc: doc('saved-import', 'English opening.', 'Existing explanation.') });
  const restored = { ...metadata('saved-import'), buildId: 'saved-import', publication: undefined };
  await state.notify({ ...publication(), undone: true, selected: restored, latest: restored });
  await state.notify(publication('2'));
  state.change({ publication: publication('2'), doc: doc('build-2', 'English opening.', 'A new explanation.', 'Existing explanation.') });
  assert.equal(await state.handlers().reveal('change-2', true), null);
  assert.deepEqual(state.locations, [[{ passage: 'e:build-2:b1' }, 'build-2', true]]);
});

test('own Undo completion captures an already displayed legacy document without requiring another render', async t => {
  const state = await setup(t, { original: null, publication: null, doc: doc('saved-import', 'English opening.', 'Existing explanation.') });
  await state.notify(publication());
  state.change({ publication: publication(), doc: doc('build-1', 'A translated opening.', 'Existing explanation.') });
  const waiting = deferred<EditorReaderUndo>();
  state.native.mock.mockImplementation(() => waiting.promise);
  const answer = state.handlers().undo('change-1', false);
  state.change({ publication: null, doc: doc('saved-import', 'English opening.', 'Existing explanation.') });
  const restored = { ...metadata('saved-import'), buildId: 'saved-import', publication: undefined };
  await act(async () => waiting.resolve({ ...nativeUndo(), selected: restored, latest: restored }));
  assert.equal((await answer).undone, true);
  await state.notify(publication('2'));
  state.change({ publication: publication('2'), doc: doc('build-2', 'English opening.', 'A new explanation.', 'Existing explanation.') });
  assert.equal(await state.handlers().reveal('change-2', true), null);
  assert.deepEqual(state.locations, [[{ passage: 'e:build-2:b1' }, 'build-2', true]]);
});

test('retrying a failed external Undo preserves its already committed legacy baseline', async t => {
  let attempts = 0;
  const state = await setup(t, { original: null, publication: null, doc: doc('saved-import', 'English opening.', 'Existing explanation.'),
    restore: async () => { if (++attempts === 1) throw new Error('Reader restore incomplete'); } });
  await state.notify(publication());
  state.change({ publication: publication(), doc: doc('build-1', 'A translated opening.', 'Existing explanation.') });
  state.change({ publication: null, doc: doc('saved-import', 'English opening.', 'Existing explanation.') });
  const restored = { ...metadata('saved-import'), buildId: 'saved-import', publication: undefined };
  await state.notify({ ...publication(), undone: true, selected: restored, latest: restored });
  assert.equal(state.hook.result.current.error, 'Reader restore incomplete');
  await act(async () => state.hook.result.current.retry?.());
  assert.equal(state.hook.result.current.error, null);
  assert.equal(attempts, 2);
  assert.equal(state.native.mock.callCount(), 0);
  await state.notify(publication('2'));
  state.change({ publication: publication('2'), doc: doc('build-2', 'English opening.', 'A new explanation.', 'Existing explanation.') });
  assert.equal(await state.handlers().reveal('change-2', true), null);
  assert.deepEqual(state.locations, [[{ passage: 'e:build-2:b1' }, 'build-2', true]]);
});

test('a restored card resolves the insertion in its saved build against the exact prior selection', async t => {
  const receipt = publication('saved');
  receipt.publication.previousBuildId = 'prior';
  const after = doc('build-saved', 'Opening', 'Added paragraph', 'Existing paragraph');
  const state = await setup(t, { original: null, publication: null, doc: after });
  state.prior.mock.mockImplementation(async () => ({ ...metadata('old'), buildId: 'prior', assets: [],
    html: '<html><body><p>Opening</p><p>Existing paragraph</p></body></html>' }));
  state.change({ publication: receipt });
  assert.equal(await state.handlers().reveal('change-saved', false), null);
  assert.deepEqual(state.locations, [[{ passage: 'e:build-saved:b1' }, 'build-saved', false]]);
  assert.deepEqual(state.prior.mock.calls[0].arguments, [scope, 'prior']);
  state.change({ doc: null, publication: null });
  assert.equal(await state.handlers().reveal('change-saved', true), null);
  assert.equal(state.prior.mock.callCount(), 1);
});

test('a restored original-based change uses Original when it finishes loading', async t => {
  const receipt = publication();
  receipt.publication.previousBuildId = null;
  const state = await setup(t, { original: null, publication: receipt });
  state.change({ original: doc('original', 'Same', 'Original') });
  assert.equal(await state.handlers().reveal('change-1', false), null);
  assert.deepEqual(state.locations, [[{ passage: 'e:build-1:b1' }, 'build-1', false]]);
  assert.equal(state.prior.mock.callCount(), 0);
});

test('a pending restored passage lookup cannot navigate after an account change, a later build, or Undo', async t => {
  for (const boundary of ['account', 'publication', 'undo', 'tab', 'displayed build']) await t.test(boundary, async t => {
    const receipt = publication();
    receipt.publication.previousBuildId = 'prior';
    let navigation = 0;
    const state = await setup(t, { publication: null, original: null, navigation: () => navigation });
    const waiting = deferred<EditorReaderDocument>();
    state.prior.mock.mockImplementationOnce(() => waiting.promise);
    state.change({ publication: receipt });
    const finding = state.handlers().reveal('change-1', false);
    if (boundary === 'tab') navigation++;
    else if (boundary === 'displayed build') state.change({ doc: doc('new', 'Other'), publication: null });
    else if (boundary === 'account') state.change({ scope: { ...scope, uid: 'other' }, doc: null, publication: null });
    else if (boundary === 'publication') await state.notify(publication('new'));
    else await state.notify({ ...receipt, undone: true, selected: null, latest: null });
    waiting.resolve({ ...metadata('old'), buildId: 'prior', assets: [], html: '<html><body><p>Same</p><p>Opening</p></body></html>' });
    assert.ok(await finding);
    assert.deepEqual(state.locations, []);
    assert.deepEqual(state.prior.mock.calls[0].arguments, [scope, 'prior']);
  });
});

test('a saved annotation arriving during its prior-build read remains the exact jump destination', async t => {
  const receipt = publication('1', 'annotations');
  receipt.publication.previousBuildId = 'prior';
  const state = await setup(t, { original: null, publication: null });
  const waiting = deferred<EditorReaderDocument | null>();
  state.prior.mock.mockImplementationOnce(() => waiting.promise);
  state.change({ publication: receipt });
  const finding = state.handlers().reveal('change-1', false);
  state.change({ annotations: { changeId: 'change-1', canUndo: true, undo: async () => true,
    annotation: { sectionId: 'e:build-1:b1', quote: 'Translated', sourcePassage: 'saved-token' } } });
  waiting.resolve(null);
  assert.equal(await finding, null);
  assert.deepEqual(state.locations, [[{ passage: 'e:build-1:b1', quote: 'Translated', occurrence: undefined, sourcePassage: 'saved-token' }, 'build-1', false]]);
});

test('a saved card refuses an unrelated prior build even when Original is readable', async t => {
  const receipt = publication();
  receipt.publication.previousBuildId = 'prior';
  const state = await setup(t, { publication: null });
  state.prior.mock.mockImplementation(async () => ({ ...metadata('wrong'), assets: [], html: '<html><body><p>Unrelated</p></body></html>' }));
  state.change({ publication: receipt });
  assert.equal(await state.handlers().reveal('change-1', false), 'The saved Reader version does not match this change.');
  assert.deepEqual(state.locations, []);
});

test('a recovered build reports the visible gaps and offers the changed passage again', async t => {
  const state = await setup(t, { doc: null, pdfOnlyBuild: 'build-1' });
  assert.equal(state.reports[0].pdfOnly, true);
  const recovered = doc('build-1', 'Same', 'Translated');
  recovered.abstract.push({ t: 'pdf-only', passages: 2 });
  recovered.body.push({ t: 'pdf-only', passages: 3 });
  state.change({ pdfOnlyBuild: null, doc: recovered });
  assert.deepEqual(state.reports.map(report => [report.pdfOnly, report.pdfOnlyPassages]), [[true, undefined], [undefined, 5]]);
  assert.equal(await state.handlers().reveal('change-1', true), null);
  assert.deepEqual(state.locations, [[{ passage: 'e:build-1:b1' }, 'build-1', true]]);
});

test('the card loses its jump when there is no changed destination or the same build loses text', async t => {
  const state = await setup(t, { original: null });
  assert.equal(state.reports.at(-1)?.canReveal, false);
  state.change({ original: doc('original', 'Same', 'Translated') });
  assert.equal(state.reports.at(-1)?.canReveal, false);
  state.change({ doc: null, pdfOnlyBuild: 'build-1' });
  assert.equal(state.reports.at(-1)?.pdfOnly, true);
  assert.equal(state.reports.at(-1)?.canReveal, false);
});

test('a restored card waits for the prior build before offering a destination', async t => {
  const receipt = publication();
  receipt.publication.previousBuildId = 'prior';
  const state = await setup(t, { publication: null });
  const waiting = deferred<EditorReaderDocument>();
  state.prior.mock.mockImplementationOnce(() => waiting.promise);
  state.change({ publication: receipt });
  assert.equal(state.reports.at(-1)?.canReveal, false);
  await act(async () => waiting.resolve({ ...metadata('old'), buildId: 'prior', assets: [],
    html: '<html><body><p>Same</p><p>Original</p></body></html>' }));
  assert.equal(state.reports.at(-1)?.canReveal, true);
  assert.equal(await state.handlers().reveal('change-1', false), null);
  assert.deepEqual(state.locations, [[{ passage: 'e:build-1:b1' }, 'build-1', false]]);
  assert.equal(state.prior.mock.callCount(), 1);
});

test('a verification failure clears when switching to Original instead of sticking in retrying state', async t => {
  const state = await setup(t, { doc: null });
  await state.notify(publication('2'));
  state.selected.mock.mockImplementationOnce(async () => { throw new Error('Could not verify selected build.'); });
  await act(async () => state.change({ publication: publication('3'), doc: doc('build-3', 'Selected translation') }));
  assert.equal(state.hook.result.current.error, 'Could not verify selected build.');
  // Switching back to Original clears the publication-bound verification failure, and retrying cannot stick.
  state.change({ publication: null, doc: null });
  assert.equal(state.hook.result.current.error, null);
  assert.equal(state.hook.result.current.retrying, false);
  await act(async () => state.hook.result.current.retry());
  assert.equal(state.hook.result.current.retrying, false);
});

test('a saved annotation opens Notes using its original identity, a deleted one still locates the passage', async t => {
  const opened: [string, boolean][] = [];
  const state = await setup(t, {
    publication: publication('1', 'annotations'),
    annotations: {
      changeId: 'change-1', annotationId: 'n1', canUndo: true, undo: async () => true,
      annotation: { sectionId: 's1', quote: 'Same' },
      openNote: (id, pointer) => { opened.push([id, pointer]); return opened.length === 1; },
    },
  });
  assert.equal(await state.handlers().reveal('change-1', true), null);
  assert.deepEqual(opened, [['n1', true]]);
  assert.equal(state.locations.length, 0, 'no version switch for a saved note');
  assert.equal(await state.handlers().reveal('change-1', false), null);
  assert.deepEqual(state.locations, [[{ passage: 's1', quote: 'Same', occurrence: undefined }, 'build-1', false]]);
});
