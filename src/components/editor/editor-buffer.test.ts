import assert from 'node:assert/strict';
import test from 'node:test';
import { settleWrite } from './editor-buffer.ts';

test('a write merged with remote edits while the reader typed on becomes a conflict that keeps their typing', () => {
  // The reviewer's case: 'base local' was sent at r0; Overleaf merged a collaborator's 'remote '
  // into r1 while the reader typed ' more'.
  const outcome = settleWrite(
    { saved: 'base', current: 'base local more', revision: 'r0', asides: ['older'] },
    'base local',
    { path: 'main.tex', content: 'remote base local', revision: 'r1' },
  );
  assert.equal(outcome.kind, 'conflict');
  assert.equal(outcome.buffer.current, 'base local more');
  assert.deepEqual(outcome.buffer.asides, ['older'], 'a draft set aside before stays');
  assert.equal(outcome.buffer.saved, 'remote base local', 'the merged text is what is on disk now');
});

test('a write merged with remote edits shows the merged text when the reader did not type on', () => {
  const outcome = settleWrite(
    { saved: 'base', current: 'base local', revision: 'r0', asides: [] },
    'base local',
    { path: 'main.tex', content: 'remote base local', revision: 'r1' },
  );
  assert.deepEqual(outcome, {
    kind: 'saved',
    buffer: { saved: 'remote base local', current: 'remote base local', revision: 'r1', asides: [] },
    show: 'remote base local',
  });
});

test('typing during a write that came back as sent stays unsaved against the new revision', () => {
  const outcome = settleWrite(
    { saved: 'base', current: 'base local more', revision: 'r0', asides: ['older'] },
    'base local',
    { path: 'main.tex', content: 'base local', revision: 'r1' },
  );
  assert.deepEqual(outcome, {
    kind: 'saved',
    buffer: { saved: 'base local', current: 'base local more', revision: 'r1', asides: ['older'] },
    show: null,
  });
});
