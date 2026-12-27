import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { mockDesktop } from '../../tests/dom/desktop.ts';
import { latexEditor, ReaderPublicationError } from './latex-editor.ts';
import type { EditorReaderAnnotations, EditorReaderAnnotationSnapshot } from '../models/latex-editor.ts';
import { deferred } from '../test-support/deferred.ts';

const originalDesktop = Object.getOwnPropertyDescriptor(globalThis, 'paperTokDesktop');
afterEach(() => {
  if (originalDesktop) Object.defineProperty(globalThis, 'paperTokDesktop', originalDesktop);
  else Reflect.deleteProperty(globalThis, 'paperTokDesktop');
});

test('editor commands wait for native account activation', async () => {
  const ready = deferred<void>();
  mockDesktop(command => command === 'editor_set_account' ? ready.promise : { path: 'main.tex', content: 'Original paper', revision: 'r1' });
  const activation = latexEditor.setAccount('alice');
  let settled = false;
  const read = latexEditor.read({ uid: 'alice', paperKey: 'paper-a' }, 'main.tex').then(value => { settled = true; return value; });
  await Promise.resolve();
  assert.equal(settled, false);
  ready.resolve();
  await activation;
  assert.deepEqual(await read, { path: 'main.tex', content: 'Original paper', revision: 'r1' });
});

test('sign-out revokes editor access immediately and closes native files after outgoing chat saves', async () => {
  const saves = deferred<void>();
  const started = deferred<void>();
  const projects = deferred<unknown>();
  const accounts: unknown[] = [];
  mockDesktop((command, args) => {
    if (command === 'editor_projects') { started.resolve(); return projects.promise; }
    if (command === 'editor_set_account') accounts.push(args.uid);
  });
  await latexEditor.setAccount('alice');
  const read = latexEditor.projects('alice');
  await started.promise;
  const closing = latexEditor.setAccount(null, saves.promise);
  projects.resolve([{ title: 'Private draft' }]);
  await assert.rejects(read, /account changed/);
  const opening = latexEditor.setAccount('bob');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(accounts, ['alice']);
  saves.resolve();
  await Promise.all([closing, opening]);
  assert.deepEqual(accounts, ['alice', null, 'bob']);
});

test('a previous account cannot receive an in-flight source response or start a new read', async () => {
  const response = deferred<unknown>();
  const started = deferred<void>();
  mockDesktop(command => {
    if (command === 'editor_read') { started.resolve(); return response.promise; }
    return undefined;
  });
  await latexEditor.setAccount('alice');
  const read = latexEditor.read({ uid: 'alice', paperKey: 'paper-a' }, 'main.tex');
  const rejected = assert.rejects(read, /account changed/);
  await started.promise;
  await latexEditor.setAccount('bob');
  response.resolve({ path: 'main.tex', content: 'Private draft', revision: 'r1' });
  await rejected;
  await assert.rejects(latexEditor.read({ uid: 'alice', paperKey: 'paper-a' }, 'main.tex'), /account changed/);
});

test('native edit conflicts remain failures and retain the draft revision sent', async () => {
  mockDesktop((command, args) => {
    if (command === 'editor_write') {
      assert.deepEqual(args, { uid: 'alice', paperKey: 'paper-a', path: 'main.tex', content: 'Translated text', expectedRevision: 'old-revision' });
      return Promise.reject('The file changed since you opened it.');
    }
    return undefined;
  });
  await latexEditor.setAccount('alice');
  await assert.rejects(latexEditor.write({ uid: 'alice', paperKey: 'paper-a' }, { path: 'main.tex', content: 'Translated text', revision: 'old-revision' }), /file changed/);
});

test('a coded Reader publication refusal keeps its code and detail, and a plain refusal stays an Error', async () => {
  const scope = { uid: 'alice', paperKey: 'paper-a' };
  const publication = { requestId: 'chat:reply', expectedRootFile: 'main.tex', edits: [] };
  let refusal: unknown = { code: 'build_failed', message: 'm', detail: 'd' };
  mockDesktop(command => (command === 'editor_publish_reader_version' ? Promise.reject(refusal) : undefined));
  await latexEditor.setAccount('alice');
  const coded = await latexEditor.publishReaderVersion(scope, publication).then(() => null, (error: unknown) => error);
  assert.ok(coded instanceof ReaderPublicationError);
  assert.deepEqual([coded.code, coded.message, coded.detail], ['build_failed', 'm', 'd']);

  refusal = { code: 'something_new', message: 'Not known yet.' };
  const unknown = await latexEditor.publishReaderVersion(scope, publication).then(() => null, (error: unknown) => error);
  assert.ok(unknown instanceof ReaderPublicationError);
  assert.deepEqual([unknown.code, unknown.message, unknown.detail], ['other', 'Not known yet.', undefined]);

  refusal = 'The paper could not be published.';
  const plain = await latexEditor.publishReaderVersion(scope, publication).then(() => null, (error: unknown) => error);
  assert.ok(plain instanceof Error);
  assert.ok(!(plain instanceof ReaderPublicationError));
  assert.equal(plain.message, 'The paper could not be published.');
});

test('a paper that does not compile keeps its own refusal code', async () => {
  mockDesktop(command => (command === 'editor_publish_reader_version' ? Promise.reject({ code: 'paper_does_not_build', message: 'The paper does not compile.' }) : undefined));
  await latexEditor.setAccount('alice');
  const refused = await latexEditor.publishReaderVersion({ uid: 'alice', paperKey: 'paper-a' }, { requestId: 'chat:reply', expectedRootFile: 'main.tex', edits: [] }).then(() => null, (error: unknown) => error);
  assert.ok(refused instanceof ReaderPublicationError);
  assert.equal(refused.code, 'paper_does_not_build');
});

test('the Reader preflight asks the Mac app about the paper and returns its answer', async () => {
  const answer = { sourceRevision: 'r1', convertible: false, reason: 'source_unsupported' };
  const asked: unknown[] = [];
  mockDesktop((command, args) => {
    if (command !== 'editor_reader_preflight') return undefined;
    asked.push(args);
    return answer;
  });
  await latexEditor.setAccount('alice');
  assert.deepEqual(await latexEditor.readerPreflight({ uid: 'alice', paperKey: 'paper-a' }, false), answer);
  assert.deepEqual(await latexEditor.readerPreflight({ uid: 'alice', paperKey: 'paper-a' }, true), answer);
  assert.deepEqual(asked, [{ uid: 'alice', paperKey: 'paper-a', cachedOnly: false }, { uid: 'alice', paperKey: 'paper-a', cachedOnly: true }]);
});

test('a publication’s stages reach only its own account and paper, and Cancel names the request', async () => {
  // The event mocks number their callbacks with the window's crypto.
  Object.defineProperty(globalThis, 'window', { value: { crypto: globalThis.crypto }, configurable: true });
  const calls: Array<{ command: string; args: unknown }> = [];
  const { emit } = mockDesktop((command, args) => { calls.push({ command, args }); return null; });
  await latexEditor.setAccount('alice');
  const heard: unknown[] = [];
  const stop = await latexEditor.onReaderPublicationProgress({ uid: 'alice', paperKey: 'paper-a' }, progress => heard.push(progress));
  emit('editor-reader-publication-progress', { uid: 'alice', paperKey: 'paper-a', requestId: 'chat-1:reply-1', stage: 'compiling' });
  emit('editor-reader-publication-progress', { uid: 'alice', paperKey: 'paper-b', requestId: 'chat-1:reply-1', stage: 'converting' });
  emit('editor-reader-publication-progress', { uid: 'bob', paperKey: 'paper-a', requestId: 'chat-1:reply-1', stage: 'converting' });
  emit('editor-reader-publication-progress', { uid: 'alice', paperKey: 'paper-a', requestId: 'chat-1:reply-1', stage: 'saving' });
  stop();
  emit('editor-reader-publication-progress', { uid: 'alice', paperKey: 'paper-a', requestId: 'chat-1:reply-2', stage: 'compiling' });
  assert.deepEqual(heard, [{ requestId: 'chat-1:reply-1', stage: 'compiling' }, { requestId: 'chat-1:reply-1', stage: 'saving' }]);

  await latexEditor.cancelReaderPublication({ uid: 'alice', paperKey: 'paper-a' }, 'chat-1:reply-1');
  assert.deepEqual(calls.filter(call => call.command === 'editor_cancel_reader_publication').map(call => call.args), [{ uid: 'alice', requestId: 'chat-1:reply-1' }]);
  // Another account's request is never cancelled.
  await assert.rejects(latexEditor.cancelReaderPublication({ uid: 'bob', paperKey: 'paper-a' }, 'chat-1:reply-1'), /account changed/);
  assert.equal(calls.filter(call => call.command === 'editor_cancel_reader_publication').length, 1);
});

test('web readers cannot invoke native source operations', async () => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { value: undefined, configurable: true });
  await assert.rejects(latexEditor.open({ uid: 'alice', paperKey: 'paper-a' }), /Mac app/);
});

test('Reader Undo sends the accepted change and source revision and preserves native conflicts', async () => {
  mockDesktop((command, args) => {
    if (command !== 'editor_reader_undo') return undefined;
    assert.deepEqual(args, { uid: 'alice', paperKey: 'paper-a', changeId: 'published-change', expectedSourceRevision: 'published-source' });
    return Promise.reject('The paper changed after this version was published.');
  });
  await latexEditor.setAccount('alice');
  await assert.rejects(latexEditor.undoReaderChange({ uid: 'alice', paperKey: 'paper-a' }, 'published-change', 'published-source'), /paper changed/);
  await latexEditor.setAccount('bob');
  await assert.rejects(latexEditor.undoReaderChange({ uid: 'alice', paperKey: 'paper-a' }, 'published-change', 'published-source'), /account changed/);
});

test('selected Reader metadata stays distinct from a newer unpublished build and is account scoped', async () => {
  const selected = { buildId: 'selected-a', publication: { changeId: 'change-a', kind: 'source', canUndo: true } };
  mockDesktop((command, args) => {
    if (command === 'editor_reader_selected') {
      assert.deepEqual(args, { uid: 'alice', paperKey: 'paper-a' });
      return selected;
    }
    if (command === 'editor_reader_latest') return { buildId: 'unpublished-b' };
    return undefined;
  });
  await latexEditor.setAccount('alice');
  const scope = { uid: 'alice', paperKey: 'paper-a' };
  assert.equal((await latexEditor.readerLatest(scope))?.buildId, 'unpublished-b');
  assert.deepEqual(await latexEditor.readerSelected(scope), selected);
  await latexEditor.setAccount('bob');
  await assert.rejects(latexEditor.readerSelected(scope), /account changed/);
});

test('ZIP export waits for native completion and returns cancellation and disk errors truthfully', async () => {
  const saved = deferred<{ filename: string; bytes: number }>();
  let outcome: 'pending' | 'cancel' | 'error' = 'pending';
  mockDesktop((command, args) => {
    if (command !== 'editor_export') return undefined;
    assert.deepEqual(args, { uid: 'alice', paperKey: 'paper-a' }, 'only the native dialog chooses a destination');
    if (outcome === 'cancel') return null;
    if (outcome === 'error') return Promise.reject('The disk is full.');
    return saved.promise;
  });
  await latexEditor.setAccount('alice');
  const scope = { uid: 'alice', paperKey: 'paper-a' };
  let finished = false;
  const exporting = latexEditor.export(scope).then(result => { finished = true; return result; });
  await Promise.resolve();
  assert.equal(finished, false);
  saved.resolve({ filename: 'translation.zip', bytes: 2048 });
  assert.deepEqual(await exporting, { filename: 'translation.zip', bytes: 2048 });
  outcome = 'cancel';
  assert.equal(await latexEditor.export(scope), null);
  outcome = 'error';
  await assert.rejects(latexEditor.export(scope), /disk is full/);
});

test('an export response from a dialog opened before sign-out cannot report success to the new session', async () => {
  const saved = deferred<{ filename: string; bytes: number }>();
  const opened = deferred<void>();
  mockDesktop(command => {
    if (command === 'editor_export') { opened.resolve(); return saved.promise; }
    return undefined;
  });
  await latexEditor.setAccount('alice');
  const exporting = latexEditor.export({ uid: 'alice', paperKey: 'paper-a' });
  const refused = assert.rejects(exporting, /account changed/);
  await opened.promise;
  await latexEditor.setAccount(null);
  await latexEditor.setAccount('alice');
  saved.resolve({ filename: 'translation.zip', bytes: 2048 });
  await refused;
});

const readerSnapshot: EditorReaderAnnotationSnapshot = { paperId: 'W1', complete: true, annotations: [] };
const readerState: EditorReaderAnnotations = { project: null, hasVerifiedSnapshot: false, annotations: [], revision: 'r1' };

test('a missing highlights reply is a retryable failure, while a reply without a project is valid', async () => {
  let answer: EditorReaderAnnotations | null = null;
  mockDesktop(command => command.startsWith('editor_reader_annotations_') ? answer : undefined);
  await latexEditor.setAccount('alice');
  const scope = { uid: 'alice', paperKey: 'missing-reply' };
  await assert.rejects(latexEditor.readerAnnotations(scope), /highlights/i);
  await assert.rejects(latexEditor.syncReaderAnnotations(scope, readerSnapshot), /highlights/i);
  await assert.rejects(latexEditor.flushReaderAnnotations(scope), /highlights/i);
  answer = readerState;
  assert.deepEqual(await latexEditor.syncReaderAnnotations(scope, readerSnapshot), readerState);
  await latexEditor.flushReaderAnnotations(scope);
});

test('Reader snapshots are delivered in order and the agent waits for the newest one', async () => {
  const first = deferred<EditorReaderAnnotations>();
  const second = deferred<EditorReaderAnnotations>();
  const started = deferred<void>();
  const snapshots: unknown[] = [];
  mockDesktop((command, args) => {
    if (command !== 'editor_reader_annotations_sync') return undefined;
    snapshots.push(args);
    started.resolve();
    return snapshots.length === 1 ? first.promise : second.promise;
  });
  await latexEditor.setAccount('alice');
  const scope = { uid: 'alice', paperKey: 'paper-a' };
  const before = latexEditor.syncReaderAnnotations(scope, { ...readerSnapshot, complete: false });
  await started.promise;
  const after = latexEditor.syncReaderAnnotations(scope, readerSnapshot);
  let flushed = false;
  const flushing = latexEditor.flushReaderAnnotations(scope).then(() => { flushed = true; });
  assert.equal(snapshots.length, 1);
  first.resolve(readerState);
  await before;
  await Promise.resolve();
  assert.equal(flushed, false);
  second.resolve(readerState);
  await after;
  await flushing;
  assert.deepEqual(snapshots, [
    { ...scope, snapshot: { ...readerSnapshot, complete: false } },
    { ...scope, snapshot: readerSnapshot },
  ]);
});

test('the agent launch barrier includes a pending canonical hash before native synchronization starts', async () => {
  const hashed = deferred<EditorReaderAnnotationSnapshot>();
  const snapshots: unknown[] = [];
  mockDesktop((command, args) => {
    if (command !== 'editor_reader_annotations_sync') return undefined;
    snapshots.push(args);
    return readerState;
  });
  await latexEditor.setAccount('alice');
  const scope = { uid: 'alice', paperKey: 'paper-a' };
  const write = latexEditor.syncReaderAnnotations(scope, () => hashed.promise);
  let flushed = false;
  const flushing = latexEditor.flushReaderAnnotations(scope).then(() => { flushed = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(flushed, false);
  assert.deepEqual(snapshots, []);
  const confirmed = { ...readerSnapshot, canonicalRevision: 'b'.repeat(64) };
  hashed.resolve(confirmed);
  await write;
  await flushing;
  assert.deepEqual(snapshots, [{ ...scope, snapshot: confirmed }]);
});

test('a failed hash remains in the same launch barrier until a newer snapshot is delivered', async () => {
  let calls = 0;
  mockDesktop(command => {
    if (command !== 'editor_reader_annotations_sync') return undefined;
    calls++;
    return readerState;
  });
  await latexEditor.setAccount('alice');
  const scope = { uid: 'alice', paperKey: 'paper-a' };
  await assert.rejects(latexEditor.syncReaderAnnotations(scope, () => Promise.reject(new Error('The canonical hash failed.'))), /canonical hash failed/);
  await assert.rejects(latexEditor.flushReaderAnnotations(scope), /canonical hash failed/);
  assert.equal(calls, 0);
  await latexEditor.syncReaderAnnotations(scope, readerSnapshot);
  await latexEditor.flushReaderAnnotations(scope);
  assert.equal(calls, 1);
});

test('signing out while a canonical hash is pending never sends the old account snapshot to native code', async () => {
  const hashed = deferred<EditorReaderAnnotationSnapshot>();
  const started = deferred<void>();
  let calls = 0;
  mockDesktop(command => { if (command === 'editor_reader_annotations_sync') calls++; });
  await latexEditor.setAccount('alice');
  const scope = { uid: 'alice', paperKey: 'paper-a' };
  const write = latexEditor.syncReaderAnnotations(scope, () => { started.resolve(); return hashed.promise; });
  const refused = assert.rejects(write, /account changed/);
  await started.promise;
  await latexEditor.setAccount('bob');
  hashed.resolve(readerSnapshot);
  await refused;
  assert.equal(calls, 0);
});

test('a failed Reader snapshot remains visible to the launch barrier until a later snapshot succeeds', async () => {
  let refused = true;
  mockDesktop(command => {
    if (command === 'editor_reader_annotations_sync') return refused ? Promise.reject('The annotation markers changed.') : readerState;
    return undefined;
  });
  await latexEditor.setAccount('alice');
  const scope = { uid: 'alice', paperKey: 'paper-a' };
  await assert.rejects(latexEditor.syncReaderAnnotations(scope, readerSnapshot), /markers changed/);
  await assert.rejects(latexEditor.flushReaderAnnotations(scope), /markers changed/);
  refused = false;
  await latexEditor.syncReaderAnnotations(scope, readerSnapshot);
  await latexEditor.flushReaderAnnotations(scope);
});

test('a send replaced by a newer one before it reached the Mac app is no failure for a later read; a withdrawn or refused send still holds the launch barrier', async () => {
  let refused = false;
  let calls = 0;
  const refusing = deferred<void>();
  mockDesktop(command => {
    if (command !== 'editor_reader_annotations_sync') return undefined;
    calls++;
    if (!refused) return readerState;
    refusing.resolve();
    return Promise.reject('The annotation markers changed.');
  });
  await latexEditor.setAccount('alice');
  const scope = { uid: 'alice', paperKey: 'paper-a' };

  // Replaced while its snapshot is hashed: its own preparation gives up, as the Reader's does, and
  // the newer send queued behind it is what later reads wait for.
  const replacedWhileHashing = new AbortController();
  const hashed = deferred<EditorReaderAnnotationSnapshot>();
  const hashing = latexEditor.syncReaderAnnotations(scope, async () => {
    const prepared = await hashed.promise;
    if (replacedWhileHashing.signal.aborted) throw new Error('The saved annotation snapshot changed before synchronization.');
    return prepared;
  }, replacedWhileHashing.signal);
  replacedWhileHashing.abort();
  const newer = latexEditor.syncReaderAnnotations(scope, readerSnapshot);
  hashed.resolve(readerSnapshot);
  await assert.rejects(hashing, /changed before synchronization/);
  await newer;
  await latexEditor.flushReaderAnnotations(scope);
  assert.equal(calls, 1, 'only the newer one was sent');

  // Withdrawn with no newer send behind it: the Mac app has nothing newer, so later reads fail.
  const withdrawn = new AbortController();
  const alone = latexEditor.syncReaderAnnotations(scope, () => Promise.resolve(readerSnapshot), withdrawn.signal);
  withdrawn.abort();
  await assert.rejects(alone, /withdrawn before it was sent/);
  await assert.rejects(latexEditor.flushReaderAnnotations(scope), /withdrawn before it was sent/);
  await latexEditor.syncReaderAnnotations(scope, readerSnapshot);
  await latexEditor.flushReaderAnnotations(scope);
  assert.equal(calls, 2);

  // A send the Mac app refused is a failure, even when it was replaced after it was sent.
  refused = true;
  const replacedAfterSending = new AbortController();
  const sent = latexEditor.syncReaderAnnotations(scope, readerSnapshot, replacedAfterSending.signal);
  await refusing.promise;
  replacedAfterSending.abort();
  await assert.rejects(sent, /markers changed/);
  await assert.rejects(latexEditor.flushReaderAnnotations(scope), /markers changed/);
  assert.equal(calls, 3);
});

test('a delivered Reader snapshot retains its native reconciliation error even when no annotation rows remain', async () => {
  const broken: EditorReaderAnnotations = { ...readerState, hasVerifiedSnapshot: true, reconciliationError: 'The generated highlights file needs repair.' };
  mockDesktop(command => command === 'editor_reader_annotations_sync' || command === 'editor_reader_annotations_read' ? broken : undefined);
  await latexEditor.setAccount('alice');
  const scope = { uid: 'alice', paperKey: 'paper-a' };
  assert.deepEqual(await latexEditor.syncReaderAnnotations(scope, readerSnapshot), broken);
  await latexEditor.flushReaderAnnotations(scope);
  assert.deepEqual(await latexEditor.readerAnnotations(scope), broken, 'delivery succeeded; placement still needs repair');
});

test('account changes revoke queued Reader snapshots before they reach native code', async () => {
  const answer = deferred<EditorReaderAnnotations>();
  const started = deferred<void>();
  let calls = 0;
  mockDesktop(command => {
    if (command !== 'editor_reader_annotations_sync') return undefined;
    calls++;
    started.resolve();
    return answer.promise;
  });
  await latexEditor.setAccount('alice');
  const scope = { uid: 'alice', paperKey: 'paper-a' };
  const first = latexEditor.syncReaderAnnotations(scope, readerSnapshot);
  await started.promise;
  const second = latexEditor.syncReaderAnnotations(scope, readerSnapshot);
  const rejected = Promise.all([assert.rejects(first, /account changed/), assert.rejects(second, /account changed/)]);
  await latexEditor.setAccount('bob');
  answer.resolve(readerState);
  await rejected;
  assert.equal(calls, 1);
});

test('manual annotation placement sends both source and annotation revisions with exact UTF-16 selection offsets', async () => {
  const scope = { uid: 'alice', paperKey: 'paper-a' };
  const placement = { id: 'h-first', path: 'main.tex', startUtf16: 3, endUtf16: 17, expectedRevision: 'source-revision', expectedAnnotationsRevision: 'annotations-revision' };
  mockDesktop((command, args) => {
    if (command === 'editor_place_reader_annotation') {
      assert.deepEqual(args, { ...scope, placement });
      return readerState;
    }
    return undefined;
  });
  await latexEditor.setAccount('alice');
  assert.deepEqual(await latexEditor.placeReaderAnnotation(scope, placement), readerState);
});

test('Reader units use the same project, root and exact edits as publication', async () => {
  const scope = { uid: 'alice', paperKey: 'paper-a' };
  const edits = [{ path: 'body.tex', expectedRevision: 'old-revision', oldText: 'Original.', newText: 'Revised.' }];
  const answer = { complete: true, units: [{ path: 'body.tex', kind: 'prose', oldText: 'Original.', newText: 'Revised.' }] };
  mockDesktop((command, args) => {
    if (command !== 'editor_reader_version_units') return undefined;
    assert.deepEqual(args, { ...scope, rootFile: 'main.tex', edits });
    return answer;
  });
  await latexEditor.setAccount('alice');
  assert.deepEqual(await latexEditor.readerVersionUnits(scope, edits, 'main.tex'), answer);
});

test('publication sends the record as a fallback and reads the saved composition verdict on replay', async () => {
  const scope = { uid: 'alice', paperKey: 'paper-a' };
  const publication = {
    requestId: 'chat:reply', expectedRootFile: 'main.tex',
    edits: [{ path: 'body.tex', expectedRevision: 'old-revision', oldText: 'Original.', newText: 'Revised.' }],
    passagesFallback: true,
    passages: {
      base: { format: 'latexml' as const, source: 'arxiv' as const, url: 'https://arxiv.org/html/1706.03762', document: '<article><p>Original.</p></article>' },
      changes: [{ id: '0123456789abcdef', operations: [{
        from: 0, to: 0, head: 0, tail: 0, citations: {}, labels: {}, was: { letters: 8, start: 'original', end: 'original' },
        shown: { letters: 0, start: '', end: '' }, pdfOnly: { passages: 1 },
      }] }],
    },
  };
  mockDesktop((command, args) => {
    if (command !== 'editor_publish_reader_version') return undefined;
    assert.deepEqual(args, { ...scope, ...publication });
    return { buildId: 'b1', sourceRevision: 'new', currentSourceRevision: 'new', builtAt: '', stale: false,
      rootFile: 'main.tex', source: 'arxiv', textAvailable: true, composed: true };
  });
  await latexEditor.setAccount('alice');
  const first = await latexEditor.publishReaderVersion(scope, publication);
  const replay = await latexEditor.publishReaderVersion(scope, publication);
  assert.deepEqual([first.buildId, first.composed, replay.buildId, replay.composed], ['b1', true, 'b1', true]);
});

function acceptedAnswer() {
  const scope = { uid: 'alice', paperKey: 'paper-a' };
  const proposal = { id: 'ai-h', path: 'chapter.tex', expectedRevision: 'b'.repeat(64), startUtf16: 2, endUtf16: 27 };
  const note = { id: proposal.id, quote: 'An observed signal.', note: 'One short pulse.', color: 'yellow' as const };
  const confirmed: EditorReaderAnnotationSnapshot = { ...readerSnapshot, canonicalRevision: 'a'.repeat(64),
    annotations: [{ ...note, sectionId: 'b1', kind: 'ai', level: 'full-text', language: 'en', paragraphIndex: 0 }] };
  const pending: EditorReaderAnnotations = { project: { id: 'p', rootFile: 'main.tex', source: 'arxiv', files: [] },
    revision: 'confirmed', hasVerifiedSnapshot: true, annotations: [{ ...note, status: 'unmatched' }] };
  return { scope, proposal, note, confirmed, pending };
}

test('a saved answer uses the proposed source range only after native matching, inside the publication barrier', async () => {
  const { scope, proposal, note, confirmed, pending } = acceptedAnswer();
  const marked: EditorReaderAnnotations = { ...pending, revision: 'marked', annotations: [{ ...note, status: 'applied' }] };
  const changed = deferred<EditorReaderAnnotations>();
  const place = deferred<void>();
  let next = pending;
  const placements: unknown[] = [];
  mockDesktop((command, data) => {
    if (command === 'editor_reader_annotations_sync') return next;
    if (command === 'editor_place_reader_annotation') { placements.push(data); place.resolve(); return changed.promise; }
    return undefined;
  });
  await latexEditor.setAccount(scope.uid);
  const write = latexEditor.syncReaderAnnotations(scope, confirmed, undefined, [proposal]);
  let ready = false;
  const barrier = latexEditor.flushReaderAnnotations(scope).then(() => { ready = true; });
  await Promise.race([place.promise, write]);
  assert.deepEqual(placements, [{ ...scope, placement: { ...proposal, expectedAnnotationsRevision: 'confirmed', suggested: true } }]);
  assert.equal(ready, false);
  changed.resolve(marked);
  assert.deepEqual(await write, marked);
  await barrier;
  assert.equal(ready, true);
  for (const skip of [marked, { ...pending, project: null }, { ...pending, hasVerifiedSnapshot: false },
    { ...pending, reconciliationError: 'The source needs repair.' }, { ...pending, annotations: [] },
    { ...pending, annotations: [{ ...note, status: 'needs-placement' as const }] }]) {
    next = skip;
    await latexEditor.syncReaderAnnotations(scope, confirmed, undefined, [proposal]);
  }
  next = pending;
  await latexEditor.syncReaderAnnotations(scope, { ...confirmed, canonicalRevision: undefined }, undefined, [proposal]);
  await latexEditor.syncReaderAnnotations(scope, { ...confirmed, annotations: [] }, undefined, [proposal]);
  assert.equal(placements.length, 1, 'never overwrite a match, restore a deleted mark, or place against unconfirmed data');
});

test('a rejected location falls back to fresh manual review without blocking builds or replaying the suggestion', async () => {
  const { scope, proposal, note, confirmed, pending } = acceptedAnswer();
  const calls: string[] = [];
  const refreshed = { ...pending, revision: 'fresh' };
  mockDesktop(command => {
    calls.push(command);
    if (command === 'editor_reader_annotations_sync') return pending;
    if (command === 'editor_place_reader_annotation') throw new Error('The saved file has changed.');
    if (command === 'editor_reader_annotations_read') return refreshed;
    return undefined;
  });
  await latexEditor.setAccount(scope.uid);
  assert.deepEqual(await latexEditor.syncReaderAnnotations(scope, confirmed, undefined, [proposal]), refreshed);
  await latexEditor.flushReaderAnnotations(scope);
  assert.deepEqual(calls, ['editor_set_account', 'editor_reader_annotations_sync', 'editor_place_reader_annotation', 'editor_reader_annotations_read']);
  calls.length = 0;
  mockDesktop(command => {
    calls.push(command);
    if (command === 'editor_reader_annotations_sync') return { ...pending, annotations: [{ ...note, status: 'ambiguous' }] };
    throw new Error('Unexpected placement');
  });
  await latexEditor.syncReaderAnnotations(scope, confirmed, undefined, [proposal]);
  assert.deepEqual(calls, ['editor_reader_annotations_sync']);
});

test('one confirmed list places distinct notes in order and leaves changed source for manual review', async () => {
  const { scope, proposal, confirmed, pending } = acceptedAnswer();
  const suggestions = [proposal, { ...proposal, id: 'same-file', startUtf16: 90, endUtf16: 135 }, { ...proposal, id: 'separate', path: 'body.tex' }];
  const batch = { ...confirmed, annotations: suggestions.map(({ id }, index) => ({ ...confirmed.annotations[0], id, quote: `Measurement ${index + 1} shows the relative phase of the field.`, note: 'Explanation ' + index })) };
  const fullScan: EditorReaderAnnotations = { ...pending, annotations: batch.annotations.map(row => ({ ...row, status: 'unmatched' })) };
  const afterFirst: EditorReaderAnnotations = { ...pending, revision: 'r2', annotations: batch.annotations.map((row, i) => ({ ...row, status: i ? 'needs-placement' : 'applied' })) };
  const scanned: EditorReaderAnnotations = { ...fullScan, revision: 'r3', annotations: [afterFirst.annotations[0], ...fullScan.annotations.slice(1)] };
  const afterLast: EditorReaderAnnotations = { ...afterFirst, revision: 'r4', annotations: afterFirst.annotations.map((row, i) => i === 2 ? { ...row, status: 'applied' } : row) };
  const placements: unknown[] = [];
  mockDesktop((command, data) => {
    if (command === 'editor_reader_annotations_sync') return fullScan;
    if (command === 'editor_reader_annotations_read') return scanned;
    if (command === 'editor_place_reader_annotation') {
      placements.push(data.placement);
      if (placements.length === 2) throw new Error('The saved file has changed.');
      return placements.length === 1 ? afterFirst : afterLast;
    }
    return undefined;
  });
  await latexEditor.setAccount(scope.uid);
  const latest = await latexEditor.syncReaderAnnotations(scope, batch, undefined, suggestions);
  assert.deepEqual(placements, [
    { ...suggestions[0], expectedAnnotationsRevision: 'confirmed', suggested: true },
    { ...suggestions[1], expectedAnnotationsRevision: 'r2', suggested: true },
    { ...suggestions[2], expectedAnnotationsRevision: 'r3', suggested: true },
  ]);
  assert.deepEqual(latest, afterLast);
  await latexEditor.flushReaderAnnotations(scope);
});

test('a failed source refresh after a rejected placement still blocks publication until a successful sync', async () => {
  const { scope, proposal, confirmed, pending } = acceptedAnswer();
  mockDesktop(command => {
    if (command === 'editor_reader_annotations_sync') return pending;
    if (command === 'editor_place_reader_annotation') throw new Error('Source changed.');
    if (command === 'editor_reader_annotations_read') throw new Error('Cannot read the project.');
    return undefined;
  });
  await latexEditor.setAccount(scope.uid);
  await assert.rejects(latexEditor.syncReaderAnnotations(scope, confirmed, undefined, [proposal]), /Cannot read the project/);
  await assert.rejects(latexEditor.flushReaderAnnotations(scope), /Cannot read the project/);
  assert.deepEqual(await latexEditor.syncReaderAnnotations(scope, confirmed), pending);
  await latexEditor.flushReaderAnnotations(scope);
});

test('withdrawing a saved note during matching prevents a late source placement', async () => {
  const scope = { uid: 'alice', paperKey: 'paper-a' };
  const proposal = { id: 'ai-h', path: 'a.tex', expectedRevision: 'b'.repeat(64), startUtf16: 2, endUtf16: 27 };
  const note = { id: proposal.id, quote: 'An observed signal.', note: 'One short pulse.', color: 'yellow' as const };
  const controller = new AbortController();
  const calls: string[] = [];
  mockDesktop(command => {
    calls.push(command);
    if (command !== 'editor_reader_annotations_sync') return undefined;
    controller.abort();
    return { project: { id: 'p', rootFile: 'main.tex', source: 'arxiv', files: [] },
      revision: 'r1', hasVerifiedSnapshot: true, annotations: [{ ...note, status: 'unmatched' }] };
  });
  await latexEditor.setAccount(scope.uid);
  await latexEditor.syncReaderAnnotations(scope, { ...readerSnapshot, canonicalRevision: 'a'.repeat(64),
    annotations: [{ ...note, sectionId: 'b1', kind: 'ai', level: 'full-text', language: 'en', paragraphIndex: 0 }] }, controller.signal, [proposal]);
  assert.deepEqual(calls, ['editor_set_account', 'editor_reader_annotations_sync']);
});
