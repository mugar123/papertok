import assert from 'node:assert/strict';
import test from 'node:test';
import type { EditorHistory } from '../../models/latex-editor.ts';
import { compareWithCurrent } from './history-compare.ts';

type Version = EditorHistory['versions'][number];
/** Files as `[path, size, content]`: two files hold the same bytes when their content is the same word. */
const version = (id: string, files: [string, number, string][], current = false): Version => ({
  id, createdAt: '2026-12-01T10:00:00Z', reason: 'saved', files: files.map(([path, size, hash]) => ({ path, size, hash })),
  totalBytes: files.reduce((sum, [, size]) => sum + size, 0), initial: false, current,
});

test('a version is compared with the source by each file’s path and content', () => {
  const now = version('now', [['main.tex', 14, 'edited'], ['refs.bib', 40, 'bib'], ['notes.tex', 9, 'swapped'], ['figures/a.png', 900, 'png']], true);
  const compared = compareWithCurrent(version('old', [['main.tex', 10, 'first'], ['refs.bib', 40, 'bib'], ['notes.tex', 9, 'typed'], ['draft.tex', 7, 'draft']]), now);
  assert.deepEqual([...compared?.differs ?? []], ['main.tex', 'notes.tex'], 'an edit that kept the file’s size is told too');
  assert.deepEqual([...compared?.onlyHere ?? []], ['draft.tex']);
  assert.deepEqual(compared?.addedSince, ['figures/a.png']);
});

test('the current source, or a history with none marked current, is compared with nothing', () => {
  const now = version('now', [['main.tex', 14, 'edited']], true);
  assert.equal(compareWithCurrent(now, now), null);
  assert.equal(compareWithCurrent(version('old', [['main.tex', 10, 'first']]), undefined), null);
});
