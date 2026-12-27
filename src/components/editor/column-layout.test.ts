import assert from 'node:assert/strict';
import test from 'node:test';
import { columnLayout, SEPARATOR } from './column-layout.ts';

const defaults = { files: 232, preview: 440, filesOpen: true };
type Layout = ReturnType<typeof columnLayout>;
/** What the source is left with beside the columns and their edges. */
const source = (width: number, layout: Layout, filesOpen = true) => width - layout.files - (filesOpen ? SEPARATOR : 0) - (layout.preview === null ? 0 : layout.preview + SEPARATOR);

test('beside the default 400px agent in a 1200px window, the 800px editor stacks the preview rather than overflow', () => {
  const layout = columnLayout(1200 - 400, defaults);
  assert.equal(layout.stacked, true, '160 + 320 + 280 and two 24px edges need 808px');
  assert.equal(layout.preview, null);
  assert.equal(layout.files, 232);
  assert.ok(source(800, layout) >= 320);
});

test('beside the agent in a 1400px window, the columns fit the 1000px editor and leave the source its 320px', () => {
  const layout = columnLayout(1400 - 400, defaults);
  assert.equal(layout.stacked, false);
  assert.deepEqual([layout.files, layout.preview], [232, 400]);
  assert.equal(source(1000, layout), 320);
});

test('in a wide editor the widths are drawn as asked, and the most a key can reach is drawn and leaves the source its 320px', () => {
  const layout = columnLayout(1400, { files: 160, preview: 440, filesOpen: true });
  assert.deepEqual([layout.files, layout.preview], [160, 440]);
  const widest = columnLayout(1400, { files: 160, preview: layout.previewMax, filesOpen: true });
  assert.equal(widest.preview, layout.previewMax, 'the width a separator announces is the one drawn');
  assert.equal(source(1400, widest), 320);
  const filesWidest = columnLayout(1400, { files: 999, preview: 440, filesOpen: true });
  assert.equal(filesWidest.files, 360);
});

test('a window made narrower shrinks the drawn columns, and wider again gives back what was asked', () => {
  const wanted = { files: 300, preview: 600, filesOpen: true };
  const narrow = columnLayout(1000, wanted);
  assert.equal(source(1000, narrow), 320);
  assert.ok(narrow.files <= 300 && narrow.preview !== null && narrow.preview >= 280);
  assert.deepEqual([columnLayout(1600, wanted).files, columnLayout(1600, wanted).preview], [300, 600]);
});

test('stacked, the files keep their width and a step to the right widens them up to what the source leaves', () => {
  const stacked = columnLayout(700, defaults);
  assert.equal(stacked.stacked, true);
  assert.equal(stacked.files, 232, 'stacking does not shrink the files');
  assert.equal(stacked.filesMax, 700 - SEPARATOR - 320);
  assert.equal(columnLayout(700, { ...defaults, files: 248 }).files, 248);
  assert.equal(columnLayout(700, { ...defaults, files: 999 }).files, stacked.filesMax);
});

test('folding the files away gives their room to the preview, and stacks later', () => {
  const folded = columnLayout(700, { ...defaults, filesOpen: false });
  assert.equal(folded.stacked, false);
  assert.equal(folded.files, 0);
  assert.equal(folded.preview, 700 - 320 - SEPARATOR);
  assert.equal(columnLayout(600, { ...defaults, filesOpen: false }).stacked, true);
});

test('below every minimum a column keeps its own minimum rather than a negative width', () => {
  const tiny = columnLayout(400, defaults);
  assert.equal(tiny.stacked, true);
  assert.equal(tiny.files, 160);
  assert.equal(tiny.filesMax, 160);
});
