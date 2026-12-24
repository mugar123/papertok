import test from 'node:test';
import assert from 'node:assert/strict';
import { OPENED_WRITE_FRESH_MS, openedWriteState, readOpenedWrite } from './agent-open-seed.ts';

const pressed = Date.parse('2026-11-26T20:00:00Z');

test('the page reads back what the tool answered for its own list or feed, and nothing for another', () => {
  const state = openedWriteState({ kind: 'list', id: 'l1', path: '/lists/l1', created: true, name: 'Where attention came from', paperCount: 5 }, pressed);
  assert.deepEqual(readOpenedWrite(state, 'list', 'l1', pressed + 50), { kind: 'list', id: 'l1', name: 'Where attention came from', paperCount: 5 });
  assert.equal(readOpenedWrite(state, 'list', 'l2', pressed + 50), null);
  assert.equal(readOpenedWrite(state, 'feed', 'l1', pressed + 50), null);
  assert.equal(readOpenedWrite({ pageMotion: 'still' }, 'list', 'l1', pressed + 50), null);
  assert.equal(readOpenedWrite(null, 'list', 'l1', pressed + 50), null);
});

test('coming back to the entry later reads nothing from the old answer', () => {
  const state = openedWriteState({ kind: 'feed', id: 'f1', path: '/feeds/f1', created: true, name: 'Attention' }, pressed);
  assert.deepEqual(readOpenedWrite(state, 'feed', 'f1', pressed + OPENED_WRITE_FRESH_MS), { kind: 'feed', id: 'f1', name: 'Attention' });
  assert.equal(readOpenedWrite(state, 'feed', 'f1', pressed + OPENED_WRITE_FRESH_MS + 1), null);
  assert.equal(readOpenedWrite({ openedWrite: { kind: 'feed', id: 'f1', name: 'Attention' } }, 'feed', 'f1', pressed), null);
});

test('a write the tool did not name stays unnamed, and malformed fields are left out', () => {
  const unnamed = openedWriteState({ kind: 'feed', id: 'f1', path: '/feeds/f1', created: true }, pressed);
  assert.deepEqual(readOpenedWrite(unnamed, 'feed', 'f1', pressed), { kind: 'feed', id: 'f1' });
  const malformed = { openedWrite: { at: pressed, kind: 'list', id: 'l1', name: '  ', paperCount: -2 } };
  assert.deepEqual(readOpenedWrite(malformed, 'list', 'l1', pressed), { kind: 'list', id: 'l1' });
  assert.deepEqual(readOpenedWrite({ openedWrite: { at: pressed, kind: 'list', id: 'l1', name: 7, paperCount: 1.5 } }, 'list', 'l1', pressed), { kind: 'list', id: 'l1' });
});
