import assert from 'node:assert/strict';
import test from 'node:test';
import { portraitCrop } from './portrait-crop.ts';

test('portrait crop selects a square within a landscape photo without enlarging pixels', () => {
  assert.deepEqual(portraitCrop(800, 400, 1, 0.5, 0.5), { x: 200, y: 0, side: 400, output: 400 });
  assert.deepEqual(portraitCrop(800, 400, 2, 1, 0), { x: 600, y: 0, side: 200, output: 200 });
});
test('portrait crop bounds positions and output size', () => {
  assert.deepEqual(portraitCrop(1200, 1800, 1, -2, 5), { x: 0, y: 600, side: 1200, output: 512 });
});
test('portrait crop refuses low resolution and excessive zoom', () => {
  assert.throws(() => portraitCrop(64, 800, 1, 0, 0), /144/);
  assert.throws(() => portraitCrop(200, 200, 3, 0, 0), /Zoom out/);
  assert.throws(() => portraitCrop(NaN, 800, 1, 0, 0), /144/);
});
