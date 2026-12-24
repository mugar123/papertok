import { mockDesktop } from '../../tests/dom/desktop.ts';
import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { Timestamp } from 'firebase/firestore';
import { loadEditorReaderAnnotations } from '../../tests/dom/component-modules.ts';
import type { EditorReaderAnnotations, EditorReaderAnnotationSnapshot, EditorScope } from '../models/latex-editor.ts';
import type { SavedReaderAnnotations, UserHighlight } from '../services/user-highlight-service.ts';
import { placementSummary } from '../components/editor/reader-placement.ts';

const scope = { uid: 'reader-a', paperKey: 'paper-a' };
const snapshot: EditorReaderAnnotationSnapshot = { paperId: 'W1', complete: true, annotations: [] };
const project = { id: 'p1', rootFile: 'main.tex', files: [], source: 'arxiv' as const };
// A paper with an editor project: the Mac app placed what it was sent.
const ready: EditorReaderAnnotations = { project, hasVerifiedSnapshot: true, revision: 'r1', annotations: [] };
const broken: EditorReaderAnnotations = { ...ready, reconciliationError: 'The generated highlights file needs repair.' };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

/** What the hook says about the highlights, without its actions. */
const answer = (app: { state: () => { sync: EditorReaderAnnotations | null | undefined; error: string | null } }) => ({ sync: app.state().sync, error: app.state().error });

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (cause: Error) => void = () => {};
  const promise = new Promise<T>((done, failed) => { resolve = done; reject = failed; });
  return { promise, resolve, reject };
}

async function reader(t: TestContext, {
  sync = () => Promise.resolve(ready),
  read = () => Promise.resolve(ready),
  initialSnapshot = snapshot,
  onSavedChange,
  onSynchronized,
}: {
  sync?: (scope: EditorScope, snapshot: EditorReaderAnnotationSnapshot) => Promise<EditorReaderAnnotations>;
  read?: (scope: EditorScope) => Promise<EditorReaderAnnotations>;
  initialSnapshot?: EditorReaderAnnotationSnapshot | null;
  onSavedChange?: () => void;
  onSynchronized?: (revision: string, snapshot: SavedReaderAnnotations) => void;
} = {}) {
  const loaded = await loadEditorReaderAnnotations();
  t.after(async () => { cleanup(); await loaded.close(); });
  const subscriptions: { scope: EditorScope; changed: () => void; answer: ReturnType<typeof deferred<() => void>> }[] = [];
  const publications = t.mock.fn(sync);
  t.mock.method(loaded.latexEditor, 'syncReaderAnnotations', (owner: EditorScope, prepared: Parameters<typeof loaded.latexEditor.syncReaderAnnotations>[1]) => typeof prepared === 'function'
    ? prepared().then(snapshot => publications(owner, snapshot)) : publications(owner, prepared));
  const reads = t.mock.method(loaded.latexEditor, 'readerAnnotations', read);
  t.mock.method(loaded.latexEditor, 'flushReaderAnnotations', async () => {});
  t.mock.method(loaded.latexEditor, 'onChanged', (owner: EditorScope, changed: () => void) => {
    const answer = deferred<() => void>();
    subscriptions.push({ scope: owner, changed, answer });
    return answer.promise;
  });
  let observed: ReturnType<typeof loaded.useEditorReaderAnnotations> = { sync: null, error: null, retry: () => {}, placing: () => ({ key: '', at: 0 }), placed: () => {} };
  type Props = { scope: EditorScope | null; snapshot: EditorReaderAnnotationSnapshot | null; error?: Error; localSave?: UserHighlight; savedSnapshot?: SavedReaderAnnotations };
  function Reader(props: Props) {
    observed = loaded.useEditorReaderAnnotations(props.scope, { snapshot: props.snapshot, error: props.error ?? null, savedSnapshot: props.savedSnapshot }, onSavedChange, props.localSave ?? null, onSynchronized);
    return null;
  }
  const view = render(createElement(Reader, { scope, snapshot: initialSnapshot }));
  return {
    state: () => observed,
    show: (props: Props) => view.rerender(createElement(Reader, props)),
    acknowledge: async (index = subscriptions.length - 1, stop = () => {}) => { await act(async () => { subscriptions[index].answer.resolve(stop); await flush(); }); },
    change: async (index = subscriptions.length - 1) => { await act(async () => { subscriptions[index].changed(); await flush(); }); },
    publications, reads, view,
  };
}

test('a resolved publication exposes a project repair error even with zero rows and keeps the original transport result', async t => {
  const app = await reader(t, { sync: async () => broken, read: async () => broken });
  await waitFor(() => assert.deepEqual(answer(app), { sync: broken, error: null }));
  assert.deepEqual(placementSummary(app.state().sync, Boolean(app.state().error)), { state: 'failed', text: 'Highlights need repair' });
  await app.acknowledge();
  assert.deepEqual(app.state().sync, broken);
  assert.equal(app.publications.mock.callCount(), 1, 'listener acknowledgement reads the result without sending another snapshot');
});

test('source changes refresh placement status without publishing the Reader snapshot again', async t => {
  let native = ready;
  const app = await reader(t, { read: async () => native });
  await app.acknowledge();
  native = broken;
  await app.change();
  assert.equal(app.state().sync?.reconciliationError, broken.reconciliationError);
  native = { ...ready, annotations: [{ id: 'h1', quote: 'Selected words', color: 'teal', status: 'ambiguous', reason: 'Two matches.' }] };
  await app.change();
  assert.deepEqual(placementSummary(app.state().sync, Boolean(app.state().error)), { state: 'pending', text: '1 highlight to place', count: 1 });
  assert.equal(app.publications.mock.callCount(), 1, 'native project events never republish server rows');
});

test('an older publication cannot replace a newer snapshot’s placement result', async t => {
  const first = deferred<EditorReaderAnnotations>();
  const second = deferred<EditorReaderAnnotations>();
  let calls = 0;
  const app = await reader(t, { sync: () => ++calls === 1 ? first.promise : second.promise });
  app.show({ scope, snapshot: { ...snapshot, complete: false } });
  await act(async () => { second.resolve({ ...ready, revision: 'newer' }); await flush(); });
  await act(async () => { first.resolve(broken); await flush(); });
  assert.equal(app.state().sync?.revision, 'newer');
  assert.equal(app.state().error, null);
});

test('an old account’s reply and late listener cannot affect the next account or a later visit to the same paper', async t => {
  const old = deferred<EditorReaderAnnotations>();
  let calls = 0;
  const app = await reader(t, { sync: () => ++calls === 1 ? old.promise : Promise.resolve(ready) });
  app.show({ scope: { uid: 'reader-b', paperKey: 'paper-a' }, snapshot });
  await waitFor(() => assert.deepEqual(app.state().sync, ready));
  app.show({ scope, snapshot });
  await waitFor(() => assert.deepEqual(app.state().sync, ready));
  await act(async () => { old.reject(new Error('Account A’s stale failure')); await flush(); });
  let stopped = 0;
  await app.acknowledge(0, () => { stopped++; });
  await app.change(0);
  assert.equal(stopped, 1);
  assert.equal(app.reads.mock.callCount(), 0, 'a stale listener cannot start even a read');
  assert.equal(app.state().error, null);
  assert.deepEqual(app.state().sync, ready);
});

test('without a confirmed snapshot the Reader reads the last native state and never republishes cached rows', async t => {
  const app = await reader(t, { initialSnapshot: null, read: async () => broken });
  await waitFor(() => assert.equal(app.state().sync?.reconciliationError, broken.reconciliationError));
  await app.acknowledge();
  assert.equal(app.publications.mock.callCount(), 0);
  assert.equal(app.state().sync?.hasVerifiedSnapshot, true);
  app.show({ scope: null, snapshot: null });
  assert.deepEqual(answer(app), { sync: null, error: null });
});

test('a failed native read is reported, and a later successful read clears that failure', async t => {
  let fail = true;
  const app = await reader(t, { read: () => fail ? Promise.reject(new Error('The local annotation state is unavailable.')) : Promise.resolve(ready) });
  await app.acknowledge();
  assert.equal(app.state().error, 'The local annotation state is unavailable.');
  assert.deepEqual(app.state().sync, ready, 'a failed refresh retains the verified passage map');
  fail = false;
  await app.change();
  assert.equal(app.state().error, null);
  assert.deepEqual(app.state().sync, ready);
});


test('only changed saved annotations publish a new version, including listener acknowledgement during synchronization', async t => {
  let published = 0;
  const pending = deferred<EditorReaderAnnotations>();
  let calls = 0;
  const app = await reader(t, { sync: () => ++calls === 1 ? Promise.resolve(ready) : pending.promise, onSavedChange: () => { published++; } });
  await app.acknowledge();
  assert.equal(published, 0, 'loading saved notes does not switch Original');
  const changed: EditorReaderAnnotationSnapshot = { ...snapshot, annotations: [{ id: 'h1', quote: 'New words.', color: 'yellow', kind: 'user', level: 'full-text', language: 'en', sectionId: 'b1', paragraphIndex: 0 }] };
  app.show({ scope, snapshot: changed });
  app.show({ scope, snapshot: { ...changed, annotations: [...changed.annotations] } });
  await app.acknowledge();
  await act(async () => { pending.resolve(ready); await flush(); });
  assert.equal(published, 1, 'registration cannot swallow the accepted annotation change');
  await app.change();
  assert.equal(published, 1, 'ordinary source refreshes do not republish the annotation');
  app.show({ scope, snapshot: { ...changed, annotations: [...changed.annotations] } });
  await flush();
  assert.equal(published, 1, 'an unchanged server list is not a new edit');
});


test('a user save made before the first confirmed list publishes once when that list arrives', async t => {
  let published = 0;
  const app = await reader(t, { initialSnapshot: null, onSavedChange: () => { published++; } });
  await app.acknowledge();
  const saved: UserHighlight = { id: 'early', paperId: 'W1', paperTitle: 'A paper', quote: 'New words.', color: 'yellow', kind: 'user', level: 'full-text', language: 'en', sectionId: 'b1', paragraphIndex: 0 };
  app.show({ scope, snapshot: null, localSave: saved });
  await app.acknowledge();
  assert.equal(published, 0, 'a native read alone cannot confirm the new saved annotation');
  const confirmed: EditorReaderAnnotationSnapshot = { ...snapshot, annotations: [{ id: saved.id, quote: saved.quote, color: 'yellow', kind: 'user', level: saved.level, language: saved.language, sectionId: saved.sectionId, paragraphIndex: saved.paragraphIndex }] };
  app.show({ scope, snapshot: confirmed, localSave: saved });
  await app.acknowledge();
  assert.equal(published, 1);
  app.show({ scope, snapshot: { ...confirmed }, localSave: saved });
  await app.acknowledge();
  assert.equal(published, 1, 'the consumed save receipt does not replay on later snapshots');
});

test('a save receipt arriving after its confirmed snapshot does not publish that revision twice', async t => {
  let published = 0;
  const app = await reader(t, { onSavedChange: () => { published++; } });
  await app.acknowledge();
  const saved: UserHighlight = { id: 'late', paperId: 'W1', paperTitle: 'A paper', quote: 'New words.', color: 'yellow', kind: 'user', level: 'full-text', language: 'en', sectionId: 'b1', paragraphIndex: 0 };
  const confirmed: EditorReaderAnnotationSnapshot = { ...snapshot, annotations: [{ id: saved.id, quote: saved.quote, color: 'yellow', kind: 'user', level: saved.level, language: saved.language, sectionId: saved.sectionId, paragraphIndex: saved.paragraphIndex }] };
  app.show({ scope, snapshot: confirmed });
  await app.acknowledge();
  assert.equal(published, 1);
  app.show({ scope, snapshot: confirmed, localSave: saved });
  await app.acknowledge();
  assert.equal(published, 1, 'Firestore and the successful write acknowledge one revision');
});

test('immutable sync revisions retain captured full rows even when a listener refresh finishes first', async t => {
  const pending = deferred<EditorReaderAnnotations>();
  const seen: Array<[string, SavedReaderAnnotations]> = [];
  const app = await reader(t, { sync: () => pending.promise, onSynchronized: (revision, saved) => { seen.push([revision, saved]); } });
  const saved: SavedReaderAnnotations = { uid: scope.uid, paperId: 'W1', status: 'ready', annotations: [] };
  app.show({ scope, snapshot, savedSnapshot: saved });
  await waitFor(() => assert.equal(app.publications.mock.callCount(), 2));
  await app.acknowledge();
  await act(async () => { pending.resolve({ ...ready, revision: 'captured' }); await flush(); });
  await waitFor(() => assert.deepEqual(seen, [['captured', saved]]));
  assert.match(app.publications.mock.calls[1].arguments[1].canonicalRevision ?? '', /^[a-f0-9]{64}$/);
  await app.change();
  assert.equal(seen.length, 1, 'source refreshes do not associate the current rows with unrelated native revisions');
});

test('obsolete or refused syncs never associate their revision with newer saved rows', async t => {
  const first = deferred<EditorReaderAnnotations>();
  const second = deferred<EditorReaderAnnotations>();
  let calls = 0;
  const seen: Array<[string, SavedReaderAnnotations]> = [];
  const app = await reader(t, { sync: () => ++calls <= 2 ? first.promise : second.promise, onSynchronized: (revision, saved) => { seen.push([revision, saved]); } });
  const before: SavedReaderAnnotations = { uid: scope.uid, paperId: 'W1', status: 'ready', annotations: [] };
  app.show({ scope, snapshot, savedSnapshot: before });
  await waitFor(() => assert.equal(app.publications.mock.callCount(), 2));
  const after = { ...before, annotations: [{ id: 'h1', paperId: 'W1', paperTitle: 'A paper', quote: 'New words.', color: 'yellow', kind: 'user', level: 'full-text', language: 'en', sectionId: 'b1', paragraphIndex: 0 } satisfies UserHighlight] };
  app.show({ scope, snapshot: { ...snapshot, annotations: after.annotations }, savedSnapshot: after });
  await act(async () => { first.resolve({ ...ready, revision: 'old' }); second.resolve({ ...broken, revision: 'failed' }); await flush(); });
  assert.deepEqual(seen, []);
});

for (const changed of ['account', 'snapshot'] as const) {
  test(`a late canonical hash cannot publish or register the old ${changed}`, async t => {
    const first = deferred<ArrayBuffer>();
    const second = deferred<ArrayBuffer>();
    let hashes = 0;
    t.mock.method(crypto.subtle, 'digest', () => ++hashes === 1 ? first.promise : second.promise);
    const seen: Array<[string, SavedReaderAnnotations]> = [];
    const app = await reader(t, { initialSnapshot: null, onSynchronized: (revision, saved) => { seen.push([revision, saved]); } });
    const before: SavedReaderAnnotations = { uid: scope.uid, paperId: 'W1', status: 'ready', annotations: [] };
    app.show({ scope, snapshot, savedSnapshot: before });
    const nextScope = changed === 'account' ? { ...scope, uid: 'another-reader' } : scope;
    const after: SavedReaderAnnotations = { ...before, uid: nextScope.uid, annotations: [{ id: 'later', paperId: 'W1', paperTitle: 'A paper', quote: 'New words.', color: 'yellow', kind: 'user', level: 'full-text', language: 'en', sectionId: 'b1', paragraphIndex: 0, createdAt: new Timestamp(20, 1) }] };
    app.show({ scope: nextScope, snapshot: { ...snapshot, annotations: [{ ...after.annotations[0], color: 'yellow' }] }, savedSnapshot: after });
    assert.equal(hashes, 2);
    await act(async () => { second.resolve(new Uint8Array(32).fill(2).buffer); await flush(); });
    await act(async () => { first.resolve(new Uint8Array(32).fill(1).buffer); await flush(); });
    assert.equal(app.publications.mock.callCount(), 1);
    assert.equal(app.publications.mock.calls[0].arguments[0].uid, nextScope.uid);
    assert.equal(app.publications.mock.calls[0].arguments[1].annotations[0].id, 'later');
    assert.deepEqual(seen, [[ready.revision, after]]);
  });
}

test('a legacy untimestamped snapshot still synchronizes without authorizing canonical Undo', async t => {
  const seen: string[] = [];
  const app = await reader(t, { initialSnapshot: null, onSynchronized: revision => { seen.push(revision); } });
  const saved: SavedReaderAnnotations = { uid: scope.uid, paperId: 'W1', status: 'ready', annotations: [{ id: 'legacy', paperId: 'W1', paperTitle: 'A paper', quote: 'New words.', color: 'yellow', kind: 'user', level: 'full-text', language: 'en', sectionId: 'b1', paragraphIndex: 0 }] };
  app.show({ scope, snapshot: { ...snapshot, annotations: [{ ...saved.annotations[0], color: 'yellow' }] }, savedSnapshot: saved });
  await waitFor(() => assert.equal(app.publications.mock.callCount(), 1));
  assert.equal(app.publications.mock.calls[0].arguments[1].canonicalRevision, undefined);
  assert.deepEqual(seen, []);
});

test('a failed canonical hash remains an error and does not send an unbound fallback snapshot', async t => {
  t.mock.method(crypto.subtle, 'digest', () => Promise.reject(new Error('Hashing unavailable.')));
  const seen: string[] = [];
  const app = await reader(t, { initialSnapshot: null, onSynchronized: revision => { seen.push(revision); } });
  app.show({ scope, snapshot, savedSnapshot: { uid: scope.uid, paperId: 'W1', status: 'ready', annotations: [] } });
  await waitFor(() => assert.equal(app.state().error, 'Hashing unavailable.'));
  assert.equal(app.publications.mock.callCount(), 0);
  assert.deepEqual(seen, []);
});


test('a send the Mac app refused is sent again when the project changes, and then settles', async t => {
  let refuse = true;
  const app = await reader(t, { sync: async () => { if (refuse) throw new Error('The Mac app could not keep these highlights.'); return ready; } });
  await waitFor(() => assert.equal(app.state().error, 'The Mac app could not keep these highlights.'));
  await app.acknowledge();
  refuse = false;
  await app.change();
  assert.equal(app.publications.mock.callCount(), 2, 'the event sends the saved highlights again');
  assert.deepEqual(answer(app), { sync: ready, error: null });
  await app.change();
  assert.equal(app.publications.mock.callCount(), 2, 'once it reached a project, later events only read');
});

test('a send answered for a paper with no project yet is sent again when the project changes', async t => {
  let answer: EditorReaderAnnotations = { ...ready, project: null };
  const app = await reader(t, { sync: async () => answer });
  await app.acknowledge();
  assert.equal(app.publications.mock.callCount(), 1, 'registering the listener only reads');
  answer = ready;
  await app.change();
  assert.equal(app.publications.mock.callCount(), 2);
  await app.change();
  assert.equal(app.publications.mock.callCount(), 2);
  assert.equal(app.reads.mock.callCount(), 2, 'one read on registration, one for the last event');
});

test('retry sends again after a refused send, and otherwise reads', async t => {
  let refuse = true;
  const app = await reader(t, { sync: async () => { if (refuse) throw new Error('Refused.'); return ready; } });
  await waitFor(() => assert.equal(app.state().error, 'Refused.'));
  refuse = false;
  await act(async () => { app.state().retry(); await flush(); });
  assert.equal(app.publications.mock.callCount(), 2);
  assert.equal(app.state().error, null);
  const reads = app.reads.mock.callCount();
  await act(async () => { app.state().retry(); await flush(); });
  assert.equal(app.publications.mock.callCount(), 2);
  assert.equal(app.reads.mock.callCount(), reads + 1);
});

test('a placement’s answer is shown without a read, and a read already out cannot replace it', async t => {
  const out = deferred<EditorReaderAnnotations>();
  let reads = 0;
  const app = await reader(t, { read: () => ++reads === 1 ? out.promise : Promise.resolve(ready) });
  await app.acknowledge();
  const started = app.state().placing();
  const placedRow = { id: 'h1', quote: 'Selected words', color: 'teal' as const, status: 'applied' as const };
  await act(async () => { app.state().placed({ ...ready, revision: 'placed', annotations: [placedRow] }, started); await flush(); });
  assert.equal(app.state().sync?.revision, 'placed');
  await act(async () => { out.resolve({ ...ready, revision: 'older', annotations: [{ ...placedRow, status: 'needs-placement' }] }); await flush(); });
  assert.equal(app.state().sync?.revision, 'placed');
  assert.equal(reads, 1);
});

test('a placement answered after the paper changed is not shown for the next paper', async t => {
  const app = await reader(t);
  await waitFor(() => assert.deepEqual(app.state().sync, ready));
  const { placed } = app.state();
  const started = app.state().placing();
  app.show({ scope: { uid: scope.uid, paperKey: 'paper-b' }, snapshot });
  await waitFor(() => assert.deepEqual(app.state().sync, ready));
  await act(async () => { placed({ ...ready, revision: 'paper-a placement' }, started); await flush(); });
  assert.equal(app.state().sync?.revision, ready.revision);
});

test('a highlight sent while one is being placed is shown with the read after it, though the placement answers last', async t => {
  // The Mac app places the highlight, then takes the send of one saved on another device that has no
  // place, then announces the change. The placement's answer reaches the editor before the other two.
  const placedRow = { id: 'h1', quote: 'Selected words', color: 'teal' as const, status: 'applied' as const };
  const arrived = { id: 'h2', quote: 'Words from another device', color: 'yellow' as const, status: 'needs-placement' as const };
  const before = { ...ready, annotations: [{ ...placedRow, status: 'needs-placement' as const }] };
  const send = deferred<EditorReaderAnnotations>();
  const read = deferred<EditorReaderAnnotations>();
  let placing = false;
  const app = await reader(t, {
    sync: () => placing ? send.promise : Promise.resolve(before),
    read: () => placing ? read.promise : Promise.resolve(before),
  });
  await app.acknowledge();
  await waitFor(() => assert.equal(app.state().sync, before));
  placing = true;
  const started = app.state().placing();
  // The account's list with the other device's highlight arrives and is sent.
  await act(async () => { app.show({ scope, snapshot: { ...snapshot } }); await flush(); });
  await app.change();
  await act(async () => { app.state().placed({ ...ready, revision: 'placed', annotations: [placedRow] }, started); await flush(); });
  assert.equal(app.state().sync?.revision, 'placed');
  await act(async () => { send.resolve({ ...ready, revision: 'sent', annotations: [placedRow, arrived] }); await flush(); });
  await act(async () => { read.resolve({ ...ready, revision: 'read', annotations: [placedRow, arrived] }); await flush(); });
  assert.equal(app.state().sync?.revision, 'read');
  assert.deepEqual(placementSummary(app.state().sync, Boolean(app.state().error)), { state: 'pending', text: '1 highlight to place', count: 1 });
});

test('a placement that answers after a read asked later has answered is not shown', async t => {
  const app = await reader(t);
  await app.acknowledge();
  const started = app.state().placing();
  const later = { ...ready, revision: 'later', annotations: [{ id: 'h1', quote: 'Selected words', color: 'teal' as const, status: 'applied' as const }] };
  app.reads.mock.mockImplementation(async () => later);
  await app.change();
  assert.equal(app.state().sync?.revision, 'later');
  await act(async () => { app.state().placed({ ...ready, revision: 'placed' }, started); await flush(); });
  assert.equal(app.state().sync?.revision, 'later');
});

test('through the Mac app: a refused send no longer holds every later read, the next project event sends it again', async t => {
  // The editor service over a stand-in for the native commands: a refused send is kept as the
  // paper's barrier, so before this change every read waited on it and failed with it.
  const native = { syncs: 0, reads: 0, refuse: true };
  const desktop = mockDesktop(async (command: string) => {
    switch (command) {
      case 'editor_set_account': return undefined;
      case 'editor_reader_annotations_read': native.reads++; return { ...ready, project: null, hasVerifiedSnapshot: false };
      case 'editor_reader_annotations_sync': native.syncs++; if (native.refuse) throw 'The Mac app could not keep these highlights.'; return ready;
      default: throw `No stand-in for ${command}`;
    }
  });
  const loaded = await loadEditorReaderAnnotations();
  await loaded.latexEditor.setAccount(scope.uid);
  t.after(async () => {
    cleanup();
    await loaded.close();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  const seen: { current: ReturnType<typeof loaded.useEditorReaderAnnotations> | null } = { current: null };
  function Reader() {
    seen.current = loaded.useEditorReaderAnnotations(scope, { snapshot, error: null });
    return null;
  }
  render(createElement(Reader));
  await waitFor(() => assert.equal(seen.current?.error, 'The Mac app could not keep these highlights.'));
  await waitFor(() => assert.ok(desktop.listening('editor-project-changed')));
  native.refuse = false;
  await act(async () => { desktop.emit('editor-project-changed', scope); await flush(); });
  await waitFor(() => assert.deepEqual(seen.current?.sync, ready));
  assert.equal(native.syncs, 2);
  assert.equal(seen.current?.error, null);
  await loaded.latexEditor.flushReaderAnnotations(scope);
});
