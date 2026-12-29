import assert from 'node:assert/strict';
import test from 'node:test';
import { EditorState } from '@codemirror/state';
import { sourceChanges } from './source-changes.ts';

test('separated replacements preserve an unchanged selection on the same line', () => {
  const state = EditorState.create({ doc: 'red middle blue', selection: { anchor: 4, head: 10 } });
  const next = state.update({ changes: sourceChanges(state.doc.toString(), 'longer middle green') }).state;
  assert.equal(next.doc.toString(), 'longer middle green');
  assert.equal(next.sliceDoc(next.selection.main.from, next.selection.main.to), 'middle');
});

test('source snapshots handle supplementary Unicode, repeated lines, empty files and whole-paper rewrites', () => {
  const cases = [
    ['𝛼 + 𝛽\n😀', '𝛾 + 𝛽\n😄'],
    ['same\nsame\nsame\n', 'same\nnew\nsame\n'],
    ['', 'First\nSecond\n'], ['All of this goes away', ''],
    ['old\n'.repeat(800), 'translated\n'.repeat(900)],
    ['prefix X unchanged Y suffix', 'prefix Z unchanged W suffix'],
  ];
  for (const [before, after] of cases) {
    const state = EditorState.create({ doc: before });
    const changes = sourceChanges(before, after);
    assert.equal(changes.apply(state.doc).toString(), after);
    changes.iterChanges((_a, _b, _c, _d, inserted) => assert.equal(/[\uD800-\uDFFF]/u.test(inserted.toString()), false));
  }
});
