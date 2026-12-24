import test from 'node:test';
import assert from 'node:assert/strict';
import { ACCOUNT_REFUSED, agentHighlightIds, alreadyHighlighted, keptMessage, refusalBeforeLocating, refusalBeforeUndo, revealTarget } from './agent-reader.ts';

const ready = { signedIn: true, readStatus: 'ready' as const, offline: false, highlights: 3 };

test('a call is looked at only once the reader is signed in, their highlights are loaded, they are online and the paper has room', () => {
  assert.equal(refusalBeforeLocating(ready), null);
  // Outside the Mac app there is no read status to wait for.
  assert.equal(refusalBeforeLocating({ ...ready, readStatus: null }), null);
  assert.equal(refusalBeforeLocating({ ...ready, signedIn: false })?.status, 'disabled');
  for (const readStatus of ['checking', 'cached', 'unavailable'] as const) {
    assert.equal(refusalBeforeLocating({ ...ready, readStatus })?.status, 'not_ready', readStatus);
  }
  assert.equal(refusalBeforeLocating({ ...ready, offline: true })?.status, 'offline');
  assert.equal(refusalBeforeLocating({ ...ready, highlights: 199 }), null);
  assert.equal(refusalBeforeLocating({ ...ready, highlights: 200 })?.status, 'paper_full');
});

test('Undo takes off only the agent\'s highlights: one the reader made, or made their own, stays', () => {
  const passages = [
    { id: 'a', kind: 'agent' as const },
    { id: 'b', kind: 'user' as const },
    { id: 'c', kind: 'ai' as const },
    { id: 'd', kind: 'agent' as const },
  ];
  assert.deepEqual(agentHighlightIds(passages, ['a', 'b', 'c', 'missing']), ['a']);
  assert.deepEqual(agentHighlightIds(passages, ['d', 'a']), ['a', 'd']);
});

test('a passage already highlighted is the agent\'s to give a note, and the reader\'s to leave alone', () => {
  const own = alreadyHighlighted({ id: 'h1', own: true, section: '4 Results', text: 'accuracy rose' });
  assert.equal(own.status, 'already_highlighted');
  assert.match(own.message ?? '', /add_note with the same quote/);
  const theirs = alreadyHighlighted({ id: 'h1', own: false, text: 'accuracy rose' });
  assert.match(theirs.message ?? '', /The reader already highlighted this passage/);
  assert.equal(theirs.section, undefined);
});

test('once the account refused a highlight, the rest of the answer is refused at once, before anything is drawn', () => {
  assert.equal(refusalBeforeLocating({ ...ready, accountRefused: true }), ACCOUNT_REFUSED);
  assert.equal(ACCOUNT_REFUSED.status, 'not_saved');
});

test('Undo waits for the account\'s highlights and a connection, which check the highlight is still the agent\'s', () => {
  assert.equal(refusalBeforeUndo({ readStatus: 'ready', offline: false }), null);
  assert.equal(refusalBeforeUndo({ readStatus: null, offline: false }), null);
  // Read from this Mac's copy only: the reader may have made it theirs elsewhere since.
  for (const readStatus of ['checking', 'cached', 'unavailable'] as const) {
    assert.match(refusalBeforeUndo({ readStatus, offline: false }) ?? '', /still loading/, readStatus);
  }
  assert.match(refusalBeforeUndo({ readStatus: 'ready', offline: true }) ?? '', /offline/);
});

test('what an Undo left is said as it is', () => {
  assert.equal(keptMessage({ asked: 2, kept: 0, failed: 0, missing: 0 }), undefined);
  assert.match(keptMessage({ asked: 1, kept: 1, failed: 0, missing: 0 }) ?? '', /note on this highlight/);
  assert.match(keptMessage({ asked: 3, kept: 2, failed: 0, missing: 0 }) ?? '', /notes on 2 of these/);
  assert.match(keptMessage({ asked: 1, kept: 0, failed: 0, missing: 1 }) ?? '', /not in the paper open now/);
  assert.match(keptMessage({ asked: 1, kept: 0, failed: 1, missing: 0 }) ?? '', /could not be removed/);
});

test('Go to finds a highlight of the open paper, and says why when it is not among them', () => {
  const passages = [{ id: 'h1', quote: 'accuracy rose' }, { id: 'h2', quote: 'the gain held' }];
  assert.deepEqual(revealTarget(passages, 'h2', 'ready'), { passage: passages[1] });
  // Deleted since, or made in another paper whose chat is shown beside this one.
  const gone = revealTarget(passages, 'h9', 'ready');
  assert.match('refused' in gone ? gone.refused : '', /no longer in the paper/);
  const loading = revealTarget([], 'h1', 'cached');
  assert.match('refused' in loading ? loading.refused : '', /still loading/);
  // Outside the Mac app there is no read status to wait for.
  assert.deepEqual(revealTarget(passages, 'h1', null), { passage: passages[0] });
});
