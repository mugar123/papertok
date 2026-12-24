import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { figureCrop } from './figure-crop.ts';

test('only an isolated drawing above the verified caption can replace a full PDF page', t => {
  const canvas = document.createElement('canvas');
  canvas.width = 600;
  canvas.height = 800;
  const viewport = { rotation: 0, scale: 1, convertToViewportPoint: (x: number, y: number) => [x, 800 - y] };
  const caption = 'Peak position of the normalized amplitude function.';
  const item = (str: string, x: number, y: number, width: number) => ({ str, transform: [10, 0, 0, 10, x, 800 - y], height: 10, width });
  const line = [item('FIG. 4.', 315, 380, 30), item('Peak position of the normalized', 350, 380, 185)];
  let left = 336;
  let bottom = 360;
  t.mock.method(canvas, 'getContext', () => ({
    getImageData(x: number, y: number, width: number, height: number) {
      const data = new Uint8ClampedArray(width * height * 4).fill(255);
      for (let row = 75; row < bottom; row++) {
        for (let col = left; col < 520; col++) data[((row - y) * width + col - x) * 4] = 0;
      }
      return { data };
    },
  }));
  const crop = (items: typeof line) => figureCrop(canvas, [item('Prose in the other column stays outside.', 50, 90, 220), ...items], viewport, 'Figure 4', caption, 6);
  const box = crop(line);
  assert.ok(box);
  assert.ok(box.y < 75 && box.y + box.height >= bottom && box.y + box.height < 370);
  assert.ok(box.x < left && box.x > 270 && box.x + box.width > 520);
  assert.equal(crop([...line, ...line]), null);
  assert.equal(crop([item('FIG. 4. A different caption entirely.', 315, 380, 220)]), null);
  assert.equal(crop([item('Body text across the same column.', 315, 120, 200), ...line]), null);
  assert.equal(crop([item('FIG. 3.', 315, 110, 30), ...line]), null);
  const centered = [item('FIG. 4. Peak position of the normalized', 195, 380, 220)];
  assert.equal(crop(centered), null, 'a centered caption cannot establish the width of separated panels');
  assert.equal(figureCrop(canvas, line, viewport, 'Figure 4', caption, 6), null, 'no independent column evidence');
  left = 310;
  assert.equal(crop(line), null, 'the left edge would cut the drawing');
  left = 336;
  bottom = 370;
  assert.equal(crop(line), null, 'no gap above the caption');
});
