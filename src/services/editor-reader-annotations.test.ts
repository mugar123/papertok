import assert from 'node:assert/strict';
import test from 'node:test';
import { Timestamp } from 'firebase/firestore';
import type { SavedReaderAnnotations, UserHighlight } from './user-highlight-service.ts';
import { editorReaderAnnotationSnapshot, editorReaderCanonicalSnapshot, readerAnnotationsAvailability } from './editor-reader-annotations.ts';

const passage: UserHighlight = {
  id: 'h-first', paperId: 'W1', paperTitle: 'A paper', quote: 'First selected words',
  sectionId: 'p7', paragraphIndex: 0, occurrence: 1, level: 'full-text', language: 'en',
  kind: 'user', color: 'teal', note: 'Check the reported units.',
  endSectionId: 'p9', endQuote: 'last selected words',
};
const saved = (annotations: UserHighlight[], status: SavedReaderAnnotations['status'] = 'ready'): SavedReaderAnnotations => ({ uid: 'alice', paperId: 'W1', status, annotations });

test('only the current account and paper’s confirmed saved rows can reconcile source annotations', () => {
  assert.equal(editorReaderAnnotationSnapshot(null, 'alice', 'W1'), null);
  assert.equal(editorReaderAnnotationSnapshot(saved([passage]), 'bob', 'W1'), null);
  assert.equal(editorReaderAnnotationSnapshot(saved([passage]), 'alice', 'W2'), null);
  for (const status of ['checking', 'cached', 'unavailable'] as const) {
    assert.equal(editorReaderAnnotationSnapshot(saved([], status), 'alice', 'W1'), null);
  }
  assert.deepEqual(editorReaderAnnotationSnapshot(saved([]), 'alice', 'W1'), { paperId: 'W1', complete: true, annotations: [] });
});

test('a range retains stable identity, both endpoints, note and color', () => {
  const snapshot = editorReaderAnnotationSnapshot(saved([passage]), 'alice', 'W1');
  assert.deepEqual(snapshot, { paperId: 'W1', complete: true, annotations: [{
    id: 'h-first', quote: 'First selected words', sectionId: 'p7', paragraphIndex: 0,
    occurrence: 1, level: 'full-text', language: 'en', kind: 'user', color: 'teal',
    note: 'Check the reported units.', endSectionId: 'p9', endQuote: 'last selected words',
  }] });
  const uncolored = { ...passage, id: 'h-uncolored', color: undefined };
  assert.equal(editorReaderAnnotationSnapshot(saved([uncolored]), 'alice', 'W1')?.annotations[0].color, 'yellow');
});

test('only rows made on the paper’s own text are sent, the AI’s answers on it included', () => {
  const row = (id: string, level: string, kind: UserHighlight['kind']): UserHighlight => ({
    id, paperId: 'W1', paperTitle: 'A paper', level, language: 'en', sectionId: 's1', paragraphIndex: 0, kind,
    quote: `${id} quote`, ...(kind === 'ai' ? { note: 'An answer the model wrote.' } : {}),
  });
  const snapshot = editorReaderAnnotationSnapshot(saved([
    row('h-full', 'full-text', 'user'),
    row('h-summary', 'university', 'user'),
    row('h-ai', 'full-text', 'ai'),
  ]), 'alice', 'W1');
  assert.deepEqual(snapshot?.annotations.map(item => [item.id, item.level, item.kind]), [['h-full', 'full-text', 'user'], ['h-ai', 'full-text', 'ai']]);
  assert.equal(snapshot?.annotations[1].note, 'An answer the model wrote.');
  assert.equal(snapshot?.complete, true);
});

test('a server query at its 200-row cap cannot remove missing source annotations', () => {
  const rows = Array.from({ length: 200 }, (_, index) => ({ ...passage, id: `h-${index}` }));
  const snapshot = editorReaderAnnotationSnapshot(saved(rows), 'alice', 'W1');
  assert.equal(snapshot?.complete, false);
  assert.equal(snapshot?.annotations.length, 200);
  const mostlySummary = rows.map((row, index) => index < 150 ? { ...row, level: 'researcher' } : row);
  const fewer = editorReaderAnnotationSnapshot(saved(mostlySummary), 'alice', 'W1');
  assert.equal(fewer?.annotations.length, 50);
  assert.equal(fewer?.complete, false, 'the capped query may have left out full-text rows');
});

test('a duplicate identity or row from another paper rejects the whole snapshot instead of authorizing partial deletion', () => {
  for (const rows of [[passage, passage], [passage, { ...passage, id: 'h-other', paperId: 'W2' }]]) {
    assert.throws(() => editorReaderAnnotationSnapshot(saved(rows), 'alice', 'W1'), /Nothing was synchronized/);
  }
});

test('canonical identity distinguishes same-content writes at exact timestamp precision and retains every saved field', async () => {
  const first = { ...passage, createdAt: new Timestamp(20, 1) };
  const identity = (row: UserHighlight) => editorReaderCanonicalSnapshot(saved([row]), 'alice', 'W1').then(snapshot => snapshot?.canonicalRevision);
  const original = await identity(first);
  assert.match(original ?? '', /^[a-f0-9]{64}$/);
  assert.notEqual(await identity({ ...first, createdAt: new Timestamp(20, 2) }), original);
  assert.notEqual(await identity({ ...first, createdAt: new Timestamp(21, 1) }), original);
  assert.notEqual(await identity({ ...first, paperTitle: 'A renamed paper' }), original, 'canonical fields omitted from native annotations still identify the row');
  assert.notEqual(await identity({ ...first, note: 'A later note.' }), original);
  assert.notEqual(await identity({ ...first, color: undefined }), original);
});

test('a highlight made on an AI summary is not part of the canonical identity', async () => {
  const first = { ...passage, createdAt: new Timestamp(20, 1) };
  const summary = { ...first, id: 'h-summary', level: 'university', note: 'On the summary.' };
  const identity = (rows: UserHighlight[]) => editorReaderCanonicalSnapshot(saved(rows), 'alice', 'W1').then(snapshot => snapshot?.canonicalRevision);
  const alone = await identity([first]);
  assert.match(alone ?? '', /^[a-f0-9]{64}$/);
  // Adding, editing or leaving unconfirmed a row that is not sent is not a new revision of what is.
  assert.equal(await identity([first, summary]), alone);
  assert.equal(await identity([first, { ...summary, note: 'Edited.' }]), alone);
  assert.equal(await identity([first, { ...summary, createdAt: { seconds: 20, nanoseconds: 1 } }]), alone);
});

test('canonical identity is stable across row and property order and scoped to the signed-in account', async () => {
  const first = { ...passage, createdAt: new Timestamp(20, 1) };
  const second = { ...passage, id: 'h-second', createdAt: new Timestamp(21, 2) };
  const reordered: UserHighlight = { createdAt: first.createdAt, ...passage };
  const original = await editorReaderCanonicalSnapshot(saved([first, second]), 'alice', 'W1');
  const reversed = await editorReaderCanonicalSnapshot(saved([second, reordered]), 'alice', 'W1');
  assert.equal(original?.canonicalRevision, reversed?.canonicalRevision);
  const otherAccount = await editorReaderCanonicalSnapshot({ ...saved([first, second]), uid: 'bob' }, 'bob', 'W1');
  assert.notEqual(original?.canonicalRevision, otherAccount?.canonicalRevision);
  assert.deepEqual(original?.annotations, editorReaderAnnotationSnapshot(saved([first, second]), 'alice', 'W1')?.annotations);
});

test('only complete confirmed timestamped rows carry canonical identity, including an empty server list', async () => {
  assert.match((await editorReaderCanonicalSnapshot(saved([]), 'alice', 'W1'))?.canonicalRevision ?? '', /^[a-f0-9]{64}$/);
  assert.equal((await editorReaderCanonicalSnapshot(saved([passage]), 'alice', 'W1'))?.canonicalRevision, undefined);
  assert.equal((await editorReaderCanonicalSnapshot(saved([{ ...passage, createdAt: { seconds: 20, nanoseconds: 1 } }]), 'alice', 'W1'))?.canonicalRevision, undefined);
  const capped = Array.from({ length: 200 }, (_, index) => ({ ...passage, id: `row-${index}`, createdAt: new Timestamp(20, 0) }));
  assert.equal((await editorReaderCanonicalSnapshot(saved(capped), 'alice', 'W1'))?.canonicalRevision, undefined);
  assert.equal(await editorReaderCanonicalSnapshot(saved([], 'cached'), 'alice', 'W1'), null);
  assert.equal(await editorReaderCanonicalSnapshot(saved([]), 'other', 'W1'), null);
});

test('the editor is told whether it has every saved highlight, some, none it can trust, or none yet', () => {
  const answered = saved([passage]);
  const snapshot = editorReaderAnnotationSnapshot(answered, 'alice', 'W1');
  assert.equal(readerAnnotationsAvailability(answered, snapshot), 'ready');
  assert.equal(readerAnnotationsAvailability(answered, snapshot && { ...snapshot, complete: false }), 'partial');
  // An answer whose rows could not be matched to the paper gives no snapshot.
  assert.equal(readerAnnotationsAvailability(answered, null), 'unavailable');
  assert.equal(readerAnnotationsAvailability(saved([], 'unavailable'), null), 'unavailable');
  for (const pending of [undefined, null, saved([], 'checking'), saved([passage], 'cached')]) {
    assert.equal(readerAnnotationsAvailability(pending, null), 'checking');
  }
});
